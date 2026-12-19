import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { env } from "../env.js";
import type { PushMessage } from "../lib/push.js";
import { NEWS_PUSH_TAG, pushToAllPhones, type Wording } from "./morning-push.js";

/** A batch counts the stories that went live in this long before the push. */
const WINDOW_MINUTES = 240;
/** Not twice within this long, whoever asks (two batches close together, a repeated call). */
const GAP_MINUTES = 20;
const SETTING_KEY = "news_push";

type Lead = { title: string; image: string | null };
export type NewStoriesPush = { status: "sent"; phones: number; stories: number } | { status: "skipped"; reason: string };

const withMore = (lead: string, more: number, line: (n: number) => string) => (more > 0 ? `${lead}\n${line(more)}` : lead);

/** Exported for tests: the three wordings, from the newest Kannada and English headlines of the batch. */
export function newStoriesWording(kn: Lead | null, en: Lead | null, count: number): Record<Wording, PushMessage> | null {
  const first = kn ?? en;
  if (!first) return null;
  const more = Math.max(0, count - 1);
  const message = (title: string, body: string, label: string, image: string | null): PushMessage => ({
    title,
    body,
    url: "/",
    tag: NEWS_PUSH_TAG,
    style: image ? "picture" : "text",
    imageUrl: image,
    // The same photo as the small picture on the right: Android shows the large one only once the notification is
    // pulled open, so without this a collapsed "new stories" push had no photo at all (owner 2026-12-19).
    avatarUrl: image,
    action: { label, url: "/" },
  });
  const knBody = (lead: Lead) => withMore(lead.title, more, (n) => `ಮತ್ತು ಇನ್ನೂ ${n} ಹೊಸ ಸುದ್ದಿ${n === 1 ? "" : "ಗಳು"}`);
  const enBody = (lead: Lead) => withMore(lead.title, more, (n) => `and ${n} more new ${n === 1 ? "story" : "stories"}`);
  return {
    // A reader of one language still hears about a batch that has nothing in it: the other language's headline.
    kn: kn ? message("ಹೊಸ ಸುದ್ದಿಗಳು ಬಂದಿವೆ", knBody(kn), "ಈಗ ಓದಿ", kn.image) : message("ಹೊಸ ಸುದ್ದಿಗಳು ಬಂದಿವೆ", enBody(first), "ಈಗ ಓದಿ", first.image),
    en: en ? message("New stories on WebNewsX", enBody(en), "Read now", en.image) : message("New stories on WebNewsX", knBody(first), "Read now", first.image),
    both: message("ಹೊಸ ಸುದ್ದಿಗಳು · New stories", kn && en ? `${kn.title}\n${en.title}` : kn ? knBody(kn) : enBody(first), "Read now", first.image),
  };
}

/**
 * "New stories" push (owner 2026-12-19: "after new article push then send notification new articles"): once a batch of
 * stories is live — the daily news agent's, or one pushed by hand — every phone with the app hears about it, with the
 * batch's newest headline in the reader's language and how many more there are. Tapping opens the home feed. A phone
 * push only (nothing in the bell); followers of a reporter still get their own push per story as always.
 *
 * In the morning it stands in for the day's "read today's latest news" push (queries/morning-push.ts): one buzz, with
 * real headlines, not two.
 */
export async function sendNewStoriesPush(): Promise<NewStoriesPush> {
  if (!env.pushEnabled) return { status: "skipped", reason: "push is not set up on this server" };

  const leads = [
    ...(await db.execute<{ language: string; title: string; image: string | null; total: number }>(sql`
      with batch as (
        select a.language, a.title, a.published_at,
               case when a.article_image_url like 'https://%' then a.article_image_url
                    when a.cover_url like 'https://%' then a.cover_url end as image
        from article a
        join "user" u on u.id = a.author_id
        where a.status = 'published' and a.title is not null and u.suspended_at is null
          and a.published_at > now() - make_interval(mins => ${WINDOW_MINUTES})
      )
      select distinct on (language) language, title, image, (select count(*)::int from batch) as total
      from batch
      where language in ('kn', 'en')
      order by language, published_at desc
    `)),
  ];
  const kn = leads.find((l) => l.language === "kn") ?? null;
  const en = leads.find((l) => l.language === "en") ?? null;
  const messages = newStoriesWording(kn, en, leads[0]?.total ?? 0);
  if (!messages) return { status: "skipped", reason: "no new Kannada or English stories in the last few hours" };

  // The claim: one caller wins, and nobody sends again for GAP_MINUTES.
  const [claim] = [
    ...(await db.execute<{ key: string }>(sql`
      insert into site_setting (key, value, updated_at)
      values (${SETTING_KEY}, ${JSON.stringify({ stories: leads[0]?.total ?? 0 })}::jsonb, now())
      on conflict (key) do update set value = excluded.value, updated_at = now()
        where site_setting.updated_at < now() - make_interval(mins => ${GAP_MINUTES})
      returning key
    `)),
  ];
  if (!claim) return { status: "skipped", reason: `a new-stories push already went out in the last ${GAP_MINUTES} minutes` };

  // Before 10:00 IST this is the morning push: mark the day as done so the plain "good morning" one stays home.
  await db.execute(sql`
    with ist as (select now() at time zone 'Asia/Kolkata' as t)
    insert into morning_push (day)
    select t::date from ist where extract(hour from t) < 10
    on conflict (day) do nothing
  `);

  const { sent, counts } = await pushToAllPhones(messages, "news-push");
  console.log(`[news-push] ${leads[0]?.total ?? 0} new stories: sent to ${sent} phone${sent === 1 ? "" : "s"} (kn ${counts.kn}, en ${counts.en}, both ${counts.both})`);
  return { status: "sent", phones: sent, stories: leads[0]?.total ?? 0 };
}
