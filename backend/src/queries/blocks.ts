import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db, type Executor } from "../db/client.js";
import { follow, user, userBlock } from "../db/schema.js";
import { toReporterLevel } from "../lib/roles.js";
import type { BlockedAccount } from "../shared/contracts.js";
import { badgeLevelSql } from "./shared.js";

/*
 * Blocking (owner 2026-12-01, Google Play's user-generated-content rule). Like Instagram it works both ways: once A
 * blocks B, neither sees the other's stories or comments in feeds and threads, and they can't follow or message each
 * other. A's profile is "not found" for B; B's profile shows A only its name with Unblock.
 */

/**
 * "No block between the viewer and the account in `authorColumn`", for drizzle queries. Always true for visitors.
 * Correlated on the column, so it works inside joins and where clauses alike.
 */
export function notBlockedWith(viewerId: string | null, authorColumn: AnyPgColumn | SQL): SQL {
  if (!viewerId) return sql`true`;
  return sql`not exists (select 1 from ${userBlock} ub where (ub.blocker_id = ${viewerId} and ub.blocked_id = ${authorColumn}) or (ub.blocker_id = ${authorColumn} and ub.blocked_id = ${viewerId}))`;
}

/** Raw-SQL twin of {@link notBlockedWith} for hand-written queries; `authorExpr` is e.g. `a.author_id`. */
export function notBlockedRaw(viewerId: string | null, authorExpr: string): SQL {
  if (!viewerId) return sql`true`;
  const author = sql.raw(authorExpr);
  return sql`not exists (select 1 from user_block ub where (ub.blocker_id = ${viewerId} and ub.blocked_id = ${author}) or (ub.blocker_id = ${author} and ub.blocked_id = ${viewerId}))`;
}

/** Which way a block runs between two accounts: the viewer blocked them, they blocked the viewer, or none. */
export async function blockBetween(viewerId: string | null, otherId: string, executor: Executor = db): Promise<{ byViewer: boolean; byThem: boolean }> {
  if (!viewerId || viewerId === otherId) return { byViewer: false, byThem: false };
  const rows = await executor
    .select({ blockerId: userBlock.blockerId })
    .from(userBlock)
    .where(
      or(
        and(eq(userBlock.blockerId, viewerId), eq(userBlock.blockedId, otherId)),
        and(eq(userBlock.blockerId, otherId), eq(userBlock.blockedId, viewerId)),
      ),
    );
  return { byViewer: rows.some((r) => r.blockerId === viewerId), byThem: rows.some((r) => r.blockerId === otherId) };
}

/** True when either account has blocked the other. */
export async function isBlockedEitherWay(a: string, b: string, executor: Executor = db): Promise<boolean> {
  const { byViewer, byThem } = await blockBetween(a, b, executor);
  return byViewer || byThem;
}

/** Blocks (or unblocks) an account. Blocking also removes any follow between the two. Idempotent. */
export async function setBlock(blockerId: string, blockedId: string, blocked: boolean): Promise<{ blocked: boolean }> {
  await db.transaction(async (tx) => {
    if (!blocked) {
      await tx.delete(userBlock).where(and(eq(userBlock.blockerId, blockerId), eq(userBlock.blockedId, blockedId)));
      return;
    }
    await tx.insert(userBlock).values({ blockerId, blockedId }).onConflictDoNothing();
    await tx
      .delete(follow)
      .where(
        or(
          and(eq(follow.followerId, blockerId), eq(follow.followingId, blockedId)),
          and(eq(follow.followerId, blockedId), eq(follow.followingId, blockerId)),
        ),
      );
  });
  return { blocked };
}

/** The accounts the viewer has blocked, most recent first (Settings → Blocked accounts). */
export async function listBlocked(blockerId: string): Promise<BlockedAccount[]> {
  const rows = await db
    .select({
      id: user.id,
      username: user.username,
      name: user.name,
      image: user.image,
      reporterLevel: badgeLevelSql,
      blockedAt: userBlock.createdAt,
    })
    .from(userBlock)
    .innerJoin(user, eq(user.id, userBlock.blockedId))
    .where(eq(userBlock.blockerId, blockerId))
    .orderBy(desc(userBlock.createdAt))
    .limit(500);
  return rows
    .filter((row) => row.username)
    .map((row) => ({
      id: row.id,
      username: row.username ?? "",
      name: row.name,
      image: row.image,
      reporterLevel: toReporterLevel(row.reporterLevel),
      blockedAt: row.blockedAt.toISOString(),
    }));
}

/** Usernames on either side of a block with the viewer — to filter shared, cached lists (Trending) per reader. */
export async function blockedUsernames(viewerId: string | null): Promise<Set<string>> {
  if (!viewerId) return new Set();
  const rows = await db
    .select({ username: user.username })
    .from(userBlock)
    .innerJoin(user, sql`${user.id} = case when ${userBlock.blockerId} = ${viewerId} then ${userBlock.blockedId} else ${userBlock.blockerId} end`)
    .where(or(eq(userBlock.blockerId, viewerId), eq(userBlock.blockedId, viewerId)));
  return new Set(rows.map((r) => r.username).filter((u): u is string => Boolean(u)));
}
