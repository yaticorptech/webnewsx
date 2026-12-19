/**
 * Publish a batch of the latest stories to the LIVE site (owner: "latest articles push to live website"). The stories
 * live in a JSON file (scripts/batches/<date>.json): news of the last day or two, rewritten in our own words,
 * Karnataka in Kannada (two from the webnews.in account), the rest in English across the other reporters.
 * No source or photo credit in the body (owner 2026-11-05): the cover is a CC0 / public-domain photo (Openverse, then
 * Wikimedia Commons) found with each story's `photo` searches; never the same photo twice. Never a made text cover
 * (owner 2026-12-14: "dont add like this" — real photos only): a story with no photo found is skipped, so give it
 * better searches (or an exact "File:…") and run again. Idempotent by title. The first story is the newest. Dry run by default; `--apply` writes.
 * `--until=19:00` (owner 2026-12-16: "schedule till evening"): instead of going live now, the stories become scheduled
 * drafts spread evenly from a few minutes from now until that time (IST), in file order; the scheduled-publish worker
 * puts each one live on time (followers' push, social posts) exactly like a story scheduled from the composer.
 *
 *   railway run -s Postgres -- sh -c 'LIVE_DB="$DATABASE_PUBLIC_URL" railway run -s api -- sh -c \
 *     "DATABASE_URL=\$LIVE_DB node --import tsx scripts/push-live-latest.ts scripts/batches/2026-12-14.json --apply"'
 */
import { eq, inArray } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { closeDatabase, db } from "../src/db/client.js";
import { article, user } from "../src/db/schema.js";
import { htmlToExcerptText, htmlToText, makeExcerpt, readingMinutes } from "../src/lib/format.js";
import { processImage } from "../src/lib/images.js";
import { sanitizeArticleHtml } from "../src/lib/sanitize.js";
import { isLinkCollision, makeShortCode, makeSlug } from "../src/lib/slug.js";
import { newImageKey, storage } from "../src/lib/storage.js";
import { sendNewStoriesPush } from "../src/queries/news-push.js";
import { notifyFollowers } from "../src/queries/notifications.js";
import { ALL_KARNATAKA, CATEGORY_VALUES, KARNATAKA_DISTRICTS, SUBCATEGORIES } from "../src/shared/contracts.js";
import type { Category, PosterTemplate } from "../src/shared/contracts.js";

const APPLY = process.argv.includes("--apply");
const FILE = process.argv.find((a) => a.endsWith(".json"));
const GAP_MINUTES = 12;
const UNTIL = process.argv.find((a) => a.startsWith("--until="))?.slice("--until=".length);
const HEADERS = { "User-Agent": "WebNewsX-editorial/1.0 (https://www.webnewsx.com)" };
const FREE = /^(CC0|Public domain|PD\b|PD-)/i;
const TEMPLATES: PosterTemplate[] = ["classic", "full-bleed", "red-band", "split", "slant", "magazine", "breaking"];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const escape = (text: string) => text.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

type Story = {
  by: string; // username
  language: "kn" | "en";
  category: Category;
  district?: string; // Karnataka only: a district or ALL_KARNATAKA
  subcategory?: string; // every other category (SUBCATEGORIES)
  title: string;
  blurb: string;
  photo: string[]; // searches, tried in turn; "ov:" = Openverse only, "File:" = that Commons file
  paragraphs: string[];
};

function check(stories: Story[]): void {
  const districts: readonly string[] = [...KARNATAKA_DISTRICTS, ALL_KARNATAKA];
  for (const s of stories) {
    const where = `"${s.title}"`;
    if (!CATEGORY_VALUES.includes(s.category)) throw new Error(`${where}: unknown category ${s.category}`);
    if (s.category === "karnataka") {
      if (!s.district || !districts.includes(s.district)) throw new Error(`${where}: district "${s.district}" not in the list`);
    } else if (!s.subcategory || !SUBCATEGORIES[s.category].includes(s.subcategory)) {
      throw new Error(`${where}: sub category "${s.subcategory}" not in the ${s.category} list`);
    }
    if (!s.title || !s.blurb || s.paragraphs.length < 2) throw new Error(`${where}: title, blurb and 2+ paragraphs needed`);
  }
}

type CommonsPage = { title: string; imageinfo?: { thumburl?: string; descriptionurl: string; width: number; height: number; extmetadata?: Record<string, { value?: string }> }[] };
type Pick = { url: string; label: string };

async function openverse(q: string, used: Set<string>): Promise<Pick | null> {
  const params = new URLSearchParams({ q, license: "cc0,pdm", category: "photograph", aspect_ratio: "wide", size: "large", page_size: "20", mature: "false" });
  const res = await fetch(`https://api.openverse.org/v1/images/?${params}`, { headers: HEADERS, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json()) as { results?: { url: string; foreign_landing_url: string; title?: string; width?: number; height?: number }[] };
  for (const r of data.results ?? []) {
    if (used.has(r.url) || (r.width && r.width < 1000) || (r.width && r.height && r.width < r.height)) continue;
    return { url: r.url, label: `openverse: ${r.title ?? q} ${r.foreign_landing_url}` };
  }
  return null;
}

async function commons(q: string, used: Set<string>): Promise<Pick | null> {
  const base = { prop: "imageinfo", iiprop: "url|extmetadata|size", iiurlwidth: "1600", format: "json", formatversion: "2" };
  const params = q.startsWith("File:")
    ? new URLSearchParams({ action: "query", titles: q, ...base })
    : new URLSearchParams({ action: "query", generator: "search", gsrnamespace: "6", gsrsearch: `${q} filetype:bitmap`, gsrlimit: "25", ...base });
  const res = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, { headers: HEADERS, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (!res?.ok) return null;
  const pages = ((await res.json()) as { query?: { pages?: CommonsPage[] } }).query?.pages ?? [];
  for (const page of pages) {
    const info = page.imageinfo?.[0];
    const licence = plain(info?.extmetadata?.LicenseShortName?.value ?? "");
    if (!info?.thumburl || !FREE.test(licence) || info.width < 1200 || info.width < info.height || used.has(info.thumburl)) continue;
    return { url: info.thumburl, label: `commons: ${page.title} (${licence})` };
  }
  return null;
}

async function download(url: string): Promise<Buffer | null> {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!res?.ok) return null;
  const buffer = Buffer.from(await res.arrayBuffer());
  return buffer.length > 20_000 ? buffer : null;
}

async function findPhoto(searches: string[], used: Set<string>): Promise<{ pick: Pick; buffer: Buffer } | null> {
  for (const q of searches) {
    const sources = q.startsWith("ov:") ? [openverse] : q.startsWith("File:") ? [commons] : [commons, openverse];
    for (const source of sources) {
      await pause(800);
      const pick = await source(q.replace(/^ov:/, ""), used);
      const buffer = pick ? await download(pick.url) : null;
      if (pick && buffer) {
        used.add(pick.url);
        return { pick, buffer };
      }
    }
  }
  return null;
}

/** `--until=HH:MM` (IST, today): one release time per story, evenly spaced from 5 minutes from now to that time. */
function releaseTimes(count: number): Date[] | null {
  if (!UNTIL) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(UNTIL);
  if (!match) throw new Error(`--until wants HH:MM (IST), got "${UNTIL}"`);
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10); // the IST calendar date
  const [, hours = "", minutes = ""] = match;
  const end = new Date(`${today}T${hours.padStart(2, "0")}:${minutes}:00+05:30`).getTime();
  const start = Date.now() + 5 * 60_000;
  if (end <= start) throw new Error(`--until=${UNTIL} IST has already passed (or is under 5 minutes away)`);
  const step = count > 1 ? (end - start) / (count - 1) : 0;
  return Array.from({ length: count }, (_, i) => new Date(start + i * step));
}

const ist = (d: Date) => d.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });

async function main() {
  if (!FILE) throw new Error("Pass the batch file, e.g. scripts/batches/2026-12-14.json");
  const stories = JSON.parse(readFileSync(FILE, "utf8")) as Story[];
  check(stories);

  const usernames = [...new Set(stories.map((s) => s.by))];
  const authors = await db.select({ id: user.id, username: user.username }).from(user).where(inArray(user.username, usernames));
  const idOf = new Map(authors.map((a) => [a.username, a.id]));
  const missing = usernames.filter((u) => !idOf.has(u));
  if (missing.length) throw new Error(`Accounts not found: ${missing.join(", ")}`);

  const releases = releaseTimes(stories.length);
  const used = new Set<string>();
  let created = 0;
  for (const [index, story] of stories.entries()) {
    const [existing] = await db.select({ id: article.id }).from(article).where(eq(article.title, story.title)).limit(1);
    if (existing) {
      console.log(`· already there: ${story.title}`);
      continue;
    }
    const found = await findPhoto(story.photo, used);
    const where = story.category === "karnataka" ? story.district : story.subcategory;
    const release = releases?.[index] ?? null;
    const when = release ? ` · goes live ${ist(release)} IST` : "";
    console.log(`${index + 1}. [@${story.by} · ${story.language} · ${story.category}/${where}]${when} ${story.title}\n   image: ${found ? found.pick.label : "NONE — skipped, needs a real photo"}`);
    if (!APPLY || !found) continue;
    const source = found.buffer;

    const authorId = idOf.get(story.by);
    if (!authorId) continue;
    let cover: Awaited<ReturnType<typeof processImage>>;
    let articleImage: Awaited<ReturnType<typeof processImage>>;
    try {
      cover = await processImage(source, "cover");
      articleImage = await processImage(source, "article");
    } catch (error) {
      console.log(`   skipped — the photo can't be used: ${error instanceof Error ? error.message : error}`);
      continue;
    }
    const coverKey = newImageKey("cover", authorId);
    const coverUrl = await storage.put(coverKey, cover.buffer, cover.contentType);
    const articleImageKey = newImageKey("cover", authorId);
    const articleImageUrl = await storage.put(articleImageKey, articleImage.buffer, articleImage.contentType);
    const bodyHtml = sanitizeArticleHtml(story.paragraphs.map((p) => `<p>${escape(p)}</p>`).join(""));
    const bodyText = htmlToText(bodyHtml);
    const scheduledAt = release;
    const publishedAt = scheduledAt ? null : new Date(Date.now() - (index * GAP_MINUTES + 2) * 60_000);
    const stamp = publishedAt ?? new Date();
    const values = {
      authorId,
      status: scheduledAt ? ("draft" as const) : ("published" as const),
      scheduledAt,
      title: story.title,
      blurb: story.blurb,
      bodyHtml,
      bodyText,
      excerpt: makeExcerpt(htmlToExcerptText(bodyHtml)),
      readingMinutes: readingMinutes(bodyText),
      coverUrl,
      coverKey,
      coverWidth: cover.width,
      coverHeight: cover.height,
      coverBlur: cover.blurDataUrl,
      articleImageUrl,
      articleImageKey,
      articleImageWidth: articleImage.width,
      articleImageHeight: articleImage.height,
      articleImageBlur: articleImage.blurDataUrl,
      category: story.category,
      district: story.category === "karnataka" ? (story.district ?? null) : null,
      subcategory: story.category === "karnataka" ? null : (story.subcategory ?? null),
      language: story.language,
      template: TEMPLATES[index % TEMPLATES.length],
      createdAt: stamp,
      updatedAt: stamp,
      publishedAt,
    };
    for (let attempt = 0; ; attempt++) {
      try {
        // A scheduled draft gets its slug and short code from the worker when it goes live.
        const [row] = await db
          .insert(article)
          .values(scheduledAt ? values : { ...values, slug: makeSlug(story.title), shortCode: makeShortCode() })
          .returning({ id: article.id });
        // Live now: the author's followers hear about it (bell + phone), like a story posted from the composer.
        if (row && !scheduledAt) await notifyFollowers(db, row.id);
        created++;
        break;
      } catch (error) {
        if (attempt < 3 && isLinkCollision(error)) continue;
        throw error;
      }
    }
  }
  console.log(APPLY ? `${created} stories ${releases ? `scheduled until ${UNTIL} IST` : "published"}` : "dry run — nothing written (add --apply)");
  // The batch is live: one "new stories" push to every phone with the app (owner 2026-12-19). `--quiet` skips it.
  if (APPLY && created > 0 && !releases && !process.argv.includes("--quiet")) {
    const push = await sendNewStoriesPush();
    console.log(push.status === "sent" ? `new-stories push sent to ${push.phones} phone${push.phones === 1 ? "" : "s"}` : `new-stories push skipped: ${push.reason}`);
  }
}

try {
  await main();
} catch (error) {
  console.error("[push-live-latest] failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
