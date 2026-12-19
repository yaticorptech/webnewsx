import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { env } from "../env.js";
import { sendPush, type PushMessage } from "../lib/push.js";

/** The earliest it goes out: 07:00 IST, in minutes after midnight. */
const FROM_MINUTE_IST = 7 * 60;
/**
 * Not at the same minute every day (owner 2026-12-19: "randomly send not at sharp 7"): each day gets its own time,
 * up to this many minutes after 07:00 — so somewhere between 07:00 and 08:30 IST. Worked out from the date, so every
 * API instance agrees on the day's time and a restart doesn't move it.
 */
const SPREAD_MINUTES = 90;
/** Not after this hour: if the server was down all morning, the day is skipped instead of buzzing phones at noon. */
const UNTIL_HOUR_IST = 10;
/** FCM takes at most 500 tokens in one multicast call. */
const CHUNK = 500;

export type Wording = "kn" | "en" | "both";

/**
 * The same tag every day: an unread push from yesterday is replaced on the phone, not stacked. Tapping opens the home
 * feed (the day's latest stories).
 */
/** Shared with the "new stories" push (queries/news-push.ts), so whichever is newer replaces the other on the phone. */
export const NEWS_PUSH_TAG = "morning-news";
const base = { url: "/", tag: NEWS_PUSH_TAG, style: "text" } as const;

/** Exported for tests. Kannada readers get Kannada, English readers English, everyone else both. */
export const MORNING_PUSH: Record<Wording, PushMessage> = {
  kn: {
    ...base,
    title: "ಶುಭೋದಯ! ಇಂದಿನ ತಾಜಾ ಸುದ್ದಿಗಳು ಸಿದ್ಧ",
    body: "ಇಂದಿನ ಪ್ರಮುಖ ಸುದ್ದಿಗಳನ್ನು ಓದಿ, ಅಪ್‌ಡೇಟ್ ಆಗಿರಿ.",
    action: { label: "ಈಗ ಓದಿ", url: "/" },
  },
  en: {
    ...base,
    title: "Good morning! Today's latest news is here",
    body: "Read today's top stories and stay updated.",
    action: { label: "Read now", url: "/" },
  },
  both: {
    ...base,
    title: "ಶುಭೋದಯ · Good morning",
    body: "ಇಂದಿನ ತಾಜಾ ಸುದ್ದಿಗಳನ್ನು ಓದಿ, ಅಪ್‌ಡೇಟ್ ಆಗಿರಿ.\nRead today's latest news and stay updated.",
    action: { label: "Read now", url: "/" },
  },
};

/** Which wording a reader gets, from the languages they chose to read (Settings → Languages). */
export function morningWording(languages: readonly string[]): Wording {
  const kn = languages.includes("kn");
  const en = languages.includes("en");
  if (kn && !en) return "kn";
  if (en && !kn) return "en";
  return "both";
}

/**
 * One push to every phone with the app, worded by the reader's languages — logged in or not (a phone without an
 * account gets `both`). People who turned push off in Settings, and suspended accounts, are left out; tokens the phone
 * maker reports dead are forgotten. Returns how many phones it went to.
 */
export async function pushToAllPhones(messages: Record<Wording, PushMessage>, label: string): Promise<{ sent: number; counts: Record<Wording, number> }> {
  const devices = [
    ...(await db.execute<{ token: string; languages: string[] }>(sql`
      select d.token, coalesce(u.preferred_languages, '{}') as languages
      from push_device d
      left join "user" u on u.id = d.user_id
      where d.user_id is null or (u.push_notifications and u.suspended_at is null)
    `)),
  ];
  const tokens: Record<Wording, string[]> = { kn: [], en: [], both: [] };
  for (const device of devices) tokens[morningWording(device.languages ?? [])].push(device.token);

  const dead: string[] = [];
  for (const wording of ["kn", "en", "both"] as const) {
    for (let i = 0; i < tokens[wording].length; i += CHUNK) {
      try {
        dead.push(...(await sendPush(tokens[wording].slice(i, i + CHUNK), messages[wording])));
      } catch (error) {
        console.warn(`[${label}] send failed:`, error instanceof Error ? error.message : error);
      }
    }
  }
  if (dead.length > 0) {
    await db.execute(sql`delete from push_device where token in (${sql.join(
      dead.map((token) => sql`${token}`),
      sql`, `,
    )})`);
  }
  return { sent: devices.length - dead.length, counts: { kn: tokens.kn.length, en: tokens.en.length, both: tokens.both.length } };
}

/**
 * The morning push (owner 2026-12-19: "send daily morning push notification to mobile phones that read todays latest
 * news and get updated like that in kannada and english"). Once a day at a time that changes daily between 07:00 and 08:30 IST, every phone with the WebNewsX
 * app gets a "read today's latest news" push, in Kannada, English or both by the reader's languages — logged in or
 * not (owner 2026-12-19: "if not logged in also send after download app"; a phone without an account gets both). A
 * phone push only: nothing is added to the bell. People who turned push off in Settings, and suspended accounts, are
 * left out. Once a day however many API instances run: the day's row in `morning_push` is the claim (migration 0092).
 */
export async function sendMorningPush(): Promise<void> {
  if (!env.pushEnabled) return;
  const [claim] = [
    ...(await db.execute<{ day: string }>(sql`
      with ist as (select now() at time zone 'Asia/Kolkata' as t)
      insert into morning_push (day)
      select t::date from ist
      where extract(hour from t) * 60 + extract(minute from t)
              >= ${FROM_MINUTE_IST} + mod(abs(hashtext('morning-push ' || t::date::text)::bigint), ${SPREAD_MINUTES + 1})
        and extract(hour from t) < ${UNTIL_HOUR_IST}
      on conflict (day) do nothing
      returning day::text as day
    `)),
  ];
  if (!claim) return;

  const { sent, counts } = await pushToAllPhones(MORNING_PUSH, "morning-push");
  await db.execute(sql`update morning_push set devices = ${sent} where day = ${claim.day}::date`);
  console.log(`[morning-push] ${claim.day}: sent to ${sent} phone${sent === 1 ? "" : "s"} (kn ${counts.kn}, en ${counts.en}, both ${counts.both})`);
}
