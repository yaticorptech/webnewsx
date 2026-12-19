import { randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db/client.js";
import { article, contentLog, siteSetting, user } from "../db/schema.js";
import { env } from "../env.js";
import { ApiError, notFound } from "../lib/errors.js";
import { publishEvent } from "../lib/events.js";
import { htmlToText, makeExcerpt, readingMinutes } from "../lib/format.js";
import { processImage } from "../lib/images.js";
import { sanitizeArticleHtml } from "../lib/sanitize.js";
import { makeShortCode, makeSlug } from "../lib/slug.js";
import { newImageKey, storage } from "../lib/storage.js";
import { readJson } from "../lib/validate.js";
import { sendNewStoriesPush } from "../queries/news-push.js";
import { notifyFollowers } from "../queries/notifications.js";
import {
  BLURB,
  CATEGORY_VALUES,
  LIMITS,
  PRESS_LANGUAGE_VALUES,
  SUBCATEGORIES,
  districtError,
} from "../shared/contracts.js";
import type { PosterTemplate } from "../shared/contracts.js";
import type { AppEnv } from "../types.js";

/** Only openly licensed sources' images (PIB: Government of India, free to reuse with credit). */
const IMAGE_HOSTS = new Set(["static.pib.gov.in", "upload.wikimedia.org", "thumb.wikimedia.org"]); // Commons serves resized photos from thumb.…
/** A Commons file may be used as a cover only under one of these (no credit line is printed, owner 2026-11-05). */
const FREE_LICENCE = /^(CC0|Public domain|PD\b|PD-)/i;
const COMMONS_HEADERS = { "User-Agent": "WebNewsX-editorial/1.0 (https://www.webnewsx.com)" };
/** The feed looks livelier when the daily stories don't all wear one poster design. */
const TEMPLATES: PosterTemplate[] = ["classic", "full-bleed", "red-band", "split", "slant", "magazine", "breaking"];

const storySchema = z.object({
  title: z.string().trim().min(10).max(LIMITS.titleMax),
  blurb: z.string().trim().min(BLURB.min).max(BLURB.hardMax),
  paragraphs: z.array(z.string().trim().min(1).max(3000)).min(2).max(12),
  /** The cover: a direct image address on an allowed host, or `commonsFile` below (one of the two). */
  imageUrl: z.string().url().max(800).optional(),
  /**
   * The cover as an exact Wikimedia Commons file ("File:….jpg") — the daily news agent's way (owner 2026-12-19): the
   * server looks the file up itself and refuses it unless it is CC0 / public domain, landscape and 1200+ px wide.
   */
  commonsFile: z.string().trim().regex(/^File:.{3,240}$/, "Use the exact Commons name, starting with File:").optional(),
  /** Both given = "Source: … · Photo: …" at the end of the story. Left out (owner 2026-11-05) = no credit line. */
  sourceName: z.string().trim().min(2).max(120).optional(),
  photoCredit: z.string().trim().min(2).max(120).optional(),
  category: z.enum(CATEGORY_VALUES),
  subcategory: z.string().trim().max(40).nullable().optional(),
  district: z.string().trim().max(60).nullable().optional(),
  language: z.enum(PRESS_LANGUAGE_VALUES).default("en"),
  /** Post as this verified reporter instead of the site's own account (owner 2026-11-02: reporters who agreed). */
  authorUsername: z.string().trim().max(40).nullable().optional(),
  /** Publish later (ISO time): the server queues it and publishes it then (owner 2026-11-02). */
  publishAt: z.string().datetime({ offset: true }).nullable().optional(),
  /** Check everything (account, place, photo) and publish nothing. */
  dryRun: z.boolean().optional(),
});

const esc = (t: string) =>
  t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function authorized(header: string | undefined): boolean {
  if (!env.IMPORT_TOKEN || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(env.IMPORT_TOKEN);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A story for the import, as sent (one shape for "now" and for a queued later publish). */
export type ImportStory = z.output<typeof storySchema>;

/** Checks the author and district before a story is published or queued (throws the same errors as the route). */
async function checkAuthor(input: ImportStory) {
  const username = input.authorUsername || env.IMPORT_AUTHOR_USERNAME;
  const [author] = await db
    .select({
      id: user.id,
      username: user.username,
      reporterLevel: user.reporterLevel,
      suspendedAt: user.suspendedAt,
    })
    .from(user)
    .where(eq(user.username, username))
    .limit(1);
  if (!author) throw notFound("Import account not found");
  if (
    input.authorUsername &&
    (author.reporterLevel !== "verified" || author.suspendedAt)
  ) {
    throw new ApiError(
      400,
      "author_not_allowed",
      "Only verified, active reporters can be posted as",
    );
  }
  if (
    input.category === "karnataka" &&
    districtError("karnataka", input.district ?? null)
  ) {
    throw new ApiError(
      400,
      "invalid_district",
      "Choose a Karnataka district (or All Karnataka)",
    );
  }
  if (input.category !== "karnataka" && input.subcategory && !SUBCATEGORIES[input.category].includes(input.subcategory)) {
    throw new ApiError(400, "invalid_subcategory", `Sub category must be one of: ${SUBCATEGORIES[input.category].join(", ")}`);
  }
  if (!input.imageUrl && !input.commonsFile) throw new ApiError(400, "image_required", "Send imageUrl or commonsFile");
  return author;
}

type CommonsInfo = { thumburl?: string; width: number; height: number; extmetadata?: Record<string, { value?: string }> };
type CommonsPage = { title: string; index?: number; imageinfo?: CommonsInfo[] };

const stripTags = (html: string | undefined) => (html ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const commonsBusy = () => new ApiError(503, "commons_busy", "Wikimedia Commons didn't answer. Try again in a minute");

/** One Commons API query. Commons answers "too busy" at times: a few tries, then null (never an empty list). */
async function commonsQuery(params: Record<string, string>, tries: number): Promise<CommonsPage[] | null> {
  const query = new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...params });
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
    const res = await fetch(`https://commons.wikimedia.org/w/api.php?${query}`, { headers: COMMONS_HEADERS, signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (!res?.ok) continue;
    const data = (await res.json().catch(() => null)) as { error?: unknown; query?: { pages?: CommonsPage[] } } | null;
    if (!data || data.error) continue;
    return data.query?.pages ?? [];
  }
  return null;
}

/** Usable as a cover with no credit line: CC0 / public domain, landscape (under 4:1), 1200+ px wide. */
function coverProblem(info: CommonsInfo): string | null {
  const licence = stripTags(info.extmetadata?.LicenseShortName?.value);
  if (!FREE_LICENCE.test(licence)) return `That photo's licence (${licence || "unknown"}) isn't CC0 or public domain`;
  if (info.width < 1200 || info.width < info.height || info.width >= info.height * 4) return "The photo must be landscape (under 4:1) and at least 1200 px wide";
  return null;
}

/** The large rendition of a Commons file, after checking its licence and shape. */
async function commonsImage(file: string): Promise<URL> {
  const pages = await commonsQuery({ titles: file, prop: "imageinfo", iiprop: "url|extmetadata|size", iiurlwidth: "1600" }, 3);
  if (!pages) throw commonsBusy();
  const info = pages[0]?.imageinfo?.[0];
  if (!info?.thumburl) throw new ApiError(400, "image_unavailable", "That Commons file wasn't found");
  const problem = coverProblem(info);
  if (problem) throw new ApiError(400, FREE_LICENCE.test(stripTags(info.extmetadata?.LicenseShortName?.value)) ? "image_unsuitable" : "image_not_free", problem);
  return new URL(info.thumburl);
}

/** Publishes one imported story now (the route, and the queue worker for stories sent with `publishAt`). */
export async function publishImport(
  input: ImportStory,
  meta: { ip: string | null; userAgent: string },
): Promise<
  | { status: "published"; id: string; slug?: string; url: string }
  | { status: "skipped"; reason: string; slug: string }
  | { status: "checked"; image: string }
> {
  const author = await checkAuthor(input);
  const [dup] = await db
    .select({ slug: article.slug })
    .from(article)
    .where(and(eq(article.authorId, author.id), eq(article.title, input.title)))
    .limit(1);
  if (dup)
    return {
      status: "skipped",
      reason: "already published",
      slug: dup.slug ?? "",
    };

  const url = input.commonsFile ? await commonsImage(input.commonsFile) : new URL(input.imageUrl ?? "");
  if (url.protocol !== "https:" || !IMAGE_HOSTS.has(url.hostname))
    throw new ApiError(
      400,
      "image_not_allowed",
      "Images must come from an openly licensed source",
    );
  const res = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    headers: input.commonsFile ? COMMONS_HEADERS : { "User-Agent": "Mozilla/5.0 (WebNewsX import)" },
  }).catch(() => null);
  if (!res?.ok)
    throw new ApiError(400, "image_unavailable", "Couldn't download the image");
  const source = Buffer.from(await res.arrayBuffer());
  // The card's cover (at most 4:1, so a panorama is refused here) and the picture inside the story.
  const cover = await processImage(source, "cover");
  const image = await processImage(source, "article");
  if (input.dryRun) return { status: "checked", image: url.href };
  const coverKey = newImageKey("cover", author.id);
  const coverUrl = await storage.put(coverKey, cover.buffer, cover.contentType);
  const key = newImageKey("cover", author.id);
  const imageUrl = await storage.put(key, image.buffer, image.contentType);

  const credit = input.sourceName && input.photoCredit ? `<p><em>Source: ${esc(input.sourceName)}. Photo: ${esc(input.photoCredit)}.</em></p>` : "";
  const bodyHtml = sanitizeArticleHtml(
    input.paragraphs.map((p) => `<p>${esc(p)}</p>`).join("") + credit,
  );
  const bodyText = htmlToText(bodyHtml);
  const now = new Date();
  const id = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(article).values({
      id,
      authorId: author.id,
      status: "published",
      title: input.title,
      bodyHtml,
      bodyText,
      blurb: input.blurb,
      excerpt: makeExcerpt(input.blurb),
      coverUrl,
      coverKey,
      coverWidth: cover.width,
      coverHeight: cover.height,
      coverBlur: cover.blurDataUrl,
      articleImageUrl: imageUrl,
      articleImageKey: key,
      articleImageWidth: image.width,
      articleImageHeight: image.height,
      articleImageBlur: image.blurDataUrl,
      category: input.category,
      subcategory:
        input.category === "karnataka" ? null : (input.subcategory ?? "Other"),
      district:
        input.category === "karnataka" ? (input.district ?? null) : null,
      language: input.language,
      template: TEMPLATES[Math.floor(Math.random() * TEMPLATES.length)],
      slug: makeSlug(input.title),
      shortCode: makeShortCode(),
      readingMinutes: readingMinutes(bodyText),
      createdAt: now,
      updatedAt: now,
      publishedAt: now,
    });
    await notifyFollowers(tx, id);
    await publishEvent(tx, { t: "article.published", id });
    await tx.insert(contentLog).values({
      userId: author.id,
      username: author.username,
      actorUsername: "scheduled-import",
      action: "published",
      articleId: id,
      articleTitle: input.title,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
  });
  const [row] = await db
    .select({ slug: article.slug })
    .from(article)
    .where(eq(article.id, id))
    .limit(1);
  return {
    status: "published",
    id,
    slug: row?.slug ?? undefined,
    url: `${env.FRONTEND_URL}/a/${row?.slug ?? ""}`,
  };
}

/**
 * Publishing later (owner 2026-11-02: "1 by 1 every 30 minutes, with my laptop closed"): a story sent with `publishAt`
 * is kept on the server (site_setting "import_queue") and the worker below publishes it when its time comes.
 */
const QUEUE_KEY = "import_queue";
type Queued = { id: string; publishAt: string; story: ImportStory };

async function readQueue(): Promise<Queued[]> {
  const [row] = await db
    .select({ value: siteSetting.value })
    .from(siteSetting)
    .where(eq(siteSetting.key, QUEUE_KEY))
    .limit(1);
  return Array.isArray(row?.value) ? (row.value as Queued[]) : [];
}
async function writeQueue(items: Queued[]): Promise<void> {
  await db
    .insert(siteSetting)
    .values({ key: QUEUE_KEY, value: items, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: siteSetting.key,
      set: { value: items, updatedAt: new Date() },
    });
}

/** Every minute: publish the queued stories that are due (oldest first). Returns the stop function (src/index.ts). */
export function startImportQueue(): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const queue = await readQueue();
      const now = Date.now();
      const due = queue
        .filter((q) => Date.parse(q.publishAt) <= now)
        .sort((x, y) => Date.parse(x.publishAt) - Date.parse(y.publishAt));
      if (due.length > 0) {
        // Take them off the queue first, so a slow publish never runs twice.
        await writeQueue(queue.filter((q) => !due.includes(q)));
        for (const item of due) {
          const result = await publishImport(item.story, {
            ip: null,
            userAgent: "scheduled-import",
          }).catch((error: unknown) => ({
            status: "failed",
            reason: error instanceof Error ? error.message : String(error),
          }));
          console.log(
            `[import] queued story "${item.story.title.slice(0, 60)}": ${result.status}`,
          );
        }
      }
    } catch (error) {
      console.warn(
        "[import] queue failed:",
        error instanceof Error ? error.message : error,
      );
    }
    running = false;
  };
  const timer = setInterval(() => void tick(), 60_000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}

/**
 * POST /api/import/story (owner 2026-10-31) — the scheduled morning run publishes a story here under the site's own
 * account (IMPORT_AUTHOR_USERNAME, @webnews.in), or a verified reporter named in `authorUsername`. Bearer IMPORT_TOKEN only; the image must be from an openly licensed
 * source and is copied into our storage; a headline already published by that account is skipped (repeat runs are
 * safe). Followers are notified like any new story, and it's written to Reporter activity.
 * The daily news agent (owner 2026-12-19, scripts/daily-news-agent.md) sends `commonsFile` and no credit fields, and
 * checks each story first with `dryRun`.
 */
export function importRoutes() {
  const app = new Hono<AppEnv>();

  app.post("/story", async (c) => {
    if (!authorized(c.req.header("authorization")))
      throw new ApiError(401, "unauthorized", "Not allowed");
    const input = await readJson(c, storySchema);
    // Later: queue it on the server (checked now, published by the worker when due).
    if (!input.dryRun && input.publishAt && Date.parse(input.publishAt) > Date.now() + 30_000) {
      await checkAuthor(input);
      const queue = await readQueue();
      const id = randomUUID();
      await writeQueue([
        ...queue,
        {
          id,
          publishAt: new Date(input.publishAt).toISOString(),
          story: input,
        },
      ]);
      return c.json(
        {
          status: "scheduled",
          id,
          publishAt: new Date(input.publishAt).toISOString(),
        },
        202,
      );
    }
    const result = await publishImport(input, {
      ip: c.get("clientIp") || null,
      userAgent:
        c.req.header("user-agent")?.slice(0, 500) ?? "scheduled-import",
    });
    return c.json(result, result.status === "published" ? 201 : 200);
  });

  // POST /api/import/announce — once a batch is live: the "new stories" push to every phone (queries/news-push.ts).
  app.post("/announce", async (c) => {
    if (!authorized(c.req.header("authorization")))
      throw new ApiError(401, "unauthorized", "Not allowed");
    return c.json(await sendNewStoriesPush());
  });

  /*
   * The daily news agent's photo desk (owner 2026-12-19). Wikimedia throttles the shared cloud machines the agent runs
   * on, so it looks photos up through this server instead. Bearer IMPORT_TOKEN, like everything here.
   */
  // GET /api/import/photos?q=<words> | ?category=<Commons category> — only photos that may be used as a cover.
  app.get("/photos", async (c) => {
    if (!authorized(c.req.header("authorization")))
      throw new ApiError(401, "unauthorized", "Not allowed");
    const q = c.req.query("q")?.trim().slice(0, 200);
    const category = c.req.query("category")?.trim().replace(/^Category:/i, "").slice(0, 200);
    if (!q && !category) throw new ApiError(400, "query_required", "Send q (search words) or category (a Commons category name)");
    const fields = { prop: "imageinfo", iiprop: "extmetadata|size" };
    let pages: CommonsPage[] | null;
    if (category) {
      pages = await commonsQuery({ generator: "categorymembers", gcmtitle: `Category:${category}`, gcmtype: "file", gcmlimit: "200", ...fields }, 5);
    } else {
      // Free photos are rare among the first 50 hits, so one search asks only for files marked CC0 / public domain
      // (their structured data), and a plain one catches the free files that carry the licence only as a template.
      const search = (words: string) => commonsQuery({ generator: "search", gsrnamespace: "6", gsrsearch: `${words} filetype:bitmap`, gsrlimit: "50", ...fields }, 4);
      const [marked, plain] = await Promise.all([search(`${q} haswbstatement:P275=Q6938433|P6216=Q19652`), search(q ?? "")]);
      const byRank = (list: CommonsPage[] | null) => [...(list ?? [])].sort((x, y) => (x.index ?? 0) - (y.index ?? 0));
      const seen = new Set<string>();
      pages = marked || plain ? [...byRank(marked), ...byRank(plain)].filter((page) => !seen.has(page.title) && seen.add(page.title)) : null;
    }
    if (!pages) throw commonsBusy();
    const items = pages
      .flatMap((page) => {
        const info = page.imageinfo?.[0];
        if (!info || !/\.(jpe?g|png)$/i.test(page.title) || coverProblem(info)) return [];
        return [
          {
            file: page.title,
            licence: stripTags(info.extmetadata?.LicenseShortName?.value),
            width: info.width,
            height: info.height,
            description: stripTags(info.extmetadata?.ImageDescription?.value).slice(0, 240),
            preview: `${env.FRONTEND_URL}/api/import/photo?file=${encodeURIComponent(page.title)}`,
          },
        ];
      })
      .slice(0, 40);
    return c.json({ items });
  });

  // GET /api/import/photo?file=File:… — a small preview of that Commons file, to look at before choosing it.
  app.get("/photo", async (c) => {
    if (!authorized(c.req.header("authorization")))
      throw new ApiError(401, "unauthorized", "Not allowed");
    const file = c.req.query("file")?.trim() ?? "";
    if (!/^File:.{3,240}$/.test(file)) throw new ApiError(400, "file_required", "Send file=File:<exact Commons name>");
    const pages = await commonsQuery({ titles: file, prop: "imageinfo", iiprop: "url", iiurlwidth: "640" }, 4);
    if (!pages) throw commonsBusy();
    const thumb = pages[0]?.imageinfo?.[0]?.thumburl;
    if (!thumb) throw notFound("That Commons file wasn't found");
    const url = new URL(thumb);
    if (url.protocol !== "https:" || !IMAGE_HOSTS.has(url.hostname)) throw notFound("That Commons file wasn't found");
    const res = await fetch(url, { headers: COMMONS_HEADERS, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!res?.ok) throw commonsBusy();
    return c.body(await res.arrayBuffer(), 200, {
      "Content-Type": res.headers.get("content-type") ?? "image/jpeg",
      "Cache-Control": "private, max-age=3600",
    });
  });

  // GET /api/import/queue — the stories waiting to be published (titles and times).
  app.get("/queue", async (c) => {
    if (!authorized(c.req.header("authorization")))
      throw new ApiError(401, "unauthorized", "Not allowed");
    const queue = await readQueue();
    return c.json({
      items: queue.map((q) => ({
        id: q.id,
        publishAt: q.publishAt,
        title: q.story.title,
        author: q.story.authorUsername ?? null,
      })),
    });
  });

  // PATCH /api/import/queue/:id { publishAt } — move a waiting story to another time (owner 2026-11-03).
  app.patch("/queue/:id", async (c) => {
    if (!authorized(c.req.header("authorization")))
      throw new ApiError(401, "unauthorized", "Not allowed");
    const { publishAt } = await readJson(
      c,
      z.object({ publishAt: z.string().datetime({ offset: true }) }),
    );
    const queue = await readQueue();
    const item = queue.find((q) => q.id === c.req.param("id"));
    if (!item) throw notFound("Queued story not found");
    item.publishAt = new Date(publishAt).toISOString();
    await writeQueue(queue);
    return c.json({ id: item.id, publishAt: item.publishAt });
  });

  // DELETE /api/import/queue/:id — drop a waiting story before it's published.
  app.delete("/queue/:id", async (c) => {
    if (!authorized(c.req.header("authorization")))
      throw new ApiError(401, "unauthorized", "Not allowed");
    const queue = await readQueue();
    const rest = queue.filter((q) => q.id !== c.req.param("id"));
    if (rest.length === queue.length) throw notFound("Queued story not found");
    await writeQueue(rest);
    return c.json({ ok: true });
  });

  return app;
}
