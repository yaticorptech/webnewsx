import { and, eq, ilike, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { user, wish } from "../db/schema.js";
import { writeAudit } from "../lib/audit.js";
import { decodeCursor, encodeCursor } from "../lib/cursor.js";
import { ApiError, notFound } from "../lib/errors.js";
import type { AdminWishRow, AdminWishStatus, AdminWishStatusFilter, Page, WishKind } from "../shared/contracts.js";
import { deleteMediaIfUnused } from "./article-write.js";
import { isUuid } from "./shared.js";
import { columns, commentsFor, toWish, type Row } from "./wishes.js";

/**
 * Birthday posts on the Editor Desk (owner 2026-12-14: "add one more section birthday posts manage delete and all same
 * like articles"): every wish and invitation, with search and filters; hide (with a reason, undoable) and delete.
 */

type Actor = { id: string };
const ADMIN = { id: "", role: "admin" as const };

export type WishFilters = {
  status: AdminWishStatusFilter;
  kind?: WishKind | undefined;
  q?: string | undefined;
  author?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  cursor: string | undefined;
  limit: number;
};

const STATUS_WHERE: Record<AdminWishStatus, SQL> = {
  live: sql`${wish.hiddenAt} is null and ${wish.scheduledAt} is null`,
  scheduled: sql`${wish.hiddenAt} is null and ${wish.scheduledAt} is not null`,
  hidden: isNotNull(wish.hiddenAt),
};

const statusOf = (row: Row): AdminWishStatus => (row.hiddenAt ? "hidden" : row.scheduledAt ? "scheduled" : "live");
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

async function toRow(row: Row): Promise<AdminWishRow> {
  const [first] = await toRows([row]);
  if (!first) throw notFound("Post not found");
  return first;
}

async function toRows(rows: Row[]): Promise<AdminWishRow[]> {
  const comments = await commentsFor(rows.map((r) => r.id));
  return rows.map((row) => ({ ...toWish(row, ADMIN, comments.get(row.id)), status: statusOf(row), hiddenReason: row.hiddenReason }));
}

/** Every wish for the desk, newest posted first. */
export async function listAdminWishes(filters: WishFilters): Promise<Page<AdminWishRow>> {
  const cursor = decodeCursor(filters.cursor);
  const conditions: SQL[] = [];
  if (filters.status !== "all") conditions.push(STATUS_WHERE[filters.status]);
  if (filters.kind) conditions.push(eq(wish.kind, filters.kind));
  if (filters.q) {
    const like = likePattern(filters.q);
    conditions.push(sql`(${ilike(wish.title, like)} or ${ilike(wish.message, like)} or ${ilike(wish.venue, like)})`);
  }
  if (filters.author) conditions.push(eq(user.username, filters.author));
  if (filters.from) conditions.push(sql`${wish.createdAt} >= ${filters.from.toISOString()}::timestamptz`);
  if (filters.to) conditions.push(sql`${wish.createdAt} < ${filters.to.toISOString()}::timestamptz`);
  if (cursor) {
    if (!isUuid(cursor.id)) throw new ApiError(400, "invalid_cursor", "Invalid pagination cursor");
    conditions.push(sql`(${wish.createdAt}, ${wish.id}) < (${cursor.at.toISOString()}::timestamptz, ${cursor.id}::uuid)`);
  }
  const rows = await db
    .select(columns)
    .from(wish)
    .innerJoin(user, eq(user.id, wish.authorId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(sql`${wish.createdAt} desc, ${wish.id} desc`)
    .limit(filters.limit + 1);
  const hasMore = rows.length > filters.limit;
  const items = hasMore ? rows.slice(0, filters.limit) : rows;
  const last = items.at(-1);
  return { items: await toRows(items), nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null };
}

async function mustWish(id: string): Promise<Row> {
  if (!isUuid(id)) throw notFound("Post not found");
  const [row] = await db.select(columns).from(wish).innerJoin(user, eq(user.id, wish.authorId)).where(eq(wish.id, id)).limit(1);
  if (!row) throw notFound("Post not found");
  return row;
}

const labelOf = (row: Pick<Row, "kind" | "title" | "username">) =>
  row.title || `${row.kind === "birthday" ? "Birthday post" : "Invitation"} by @${row.username ?? "member"}`;

/** Takes a wish off the feed and the poster's profile; the desk still sees it, marked hidden. */
export async function hideWish(actor: Actor, id: string, reason: string): Promise<AdminWishRow> {
  const row = await mustWish(id);
  if (!row.hiddenAt) {
    await db.transaction(async (tx) => {
      await tx.update(wish).set({ hiddenAt: new Date(), hiddenReason: reason }).where(eq(wish.id, id));
      await writeAudit(tx, { actorId: actor.id, action: "wish.hide", targetType: "wish", targetId: id, targetLabel: labelOf(row), meta: { reason, kind: row.kind } });
    });
  }
  return toRow(await mustWish(id));
}

export async function unhideWish(actor: Actor, id: string): Promise<AdminWishRow> {
  const row = await mustWish(id);
  if (row.hiddenAt) {
    await db.transaction(async (tx) => {
      await tx.update(wish).set({ hiddenAt: null, hiddenReason: null }).where(eq(wish.id, id));
      await writeAudit(tx, { actorId: actor.id, action: "wish.unhide", targetType: "wish", targetId: id, targetLabel: labelOf(row), meta: { kind: row.kind } });
    });
  }
  return toRow(await mustWish(id));
}

/** Deletes a wish for good (its quick wishes cascade); its photo goes too once nothing else uses it. */
export async function adminDeleteWish(actor: Actor, id: string, reason: string | null): Promise<void> {
  const row = await mustWish(id);
  await db.transaction(async (tx) => {
    await tx.delete(wish).where(eq(wish.id, id));
    await writeAudit(tx, {
      actorId: actor.id,
      action: "wish.delete",
      targetType: "wish",
      targetId: id,
      targetLabel: labelOf(row),
      meta: { reason, kind: row.kind, authorId: row.authorId },
    });
  });
  if (row.photoKey) {
    const [shared] = await db.select({ id: wish.id }).from(wish).where(and(eq(wish.photoKey, row.photoKey), ne(wish.id, id))).limit(1);
    if (!shared) await deleteMediaIfUnused(row.photoKey);
  }
}
