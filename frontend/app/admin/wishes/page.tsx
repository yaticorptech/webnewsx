import type { Metadata } from "next";
import { param, pick } from "@/components/admin/server-loaders";
import { WishesView, type WishFilters } from "@/components/admin/wishes-view";
import { getAdminWishes } from "@/lib/server-api";
import { requireAdmin } from "@/lib/session";
import { WISH_KINDS, type AdminWishStatusFilter } from "@/lib/shared/contracts";

export const metadata: Metadata = { title: "Birthday posts" };

const STATUSES = ["all", "live", "scheduled", "hidden"] as const satisfies readonly AdminWishStatusFilter[];
const KINDS = ["", ...WISH_KINDS] as const;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Birthday posts & invitations on the Editor Desk (owner 2026-12-14: "manage, delete and all, same like articles"). */
export default async function AdminWishesPage({ searchParams }: PageProps<"/admin/wishes">) {
  await requireAdmin();
  const sp = await searchParams;
  const from = param(sp.from);
  const to = param(sp.to);
  const kind = pick(param(sp.kind) ?? "", KINDS, "");
  const filters: WishFilters = {
    status: pick(param(sp.status), STATUSES, "all"),
    q: param(sp.q)?.slice(0, 100),
    author: param(sp.author)?.replace(/^@/, "").slice(0, 31),
    kind: kind || undefined,
    from: from && DATE.test(from) ? from : undefined,
    to: to && DATE.test(to) ? to : undefined,
  };
  // Only the default view is server-rendered; filtered deep links load on the client (same as Stories).
  const isDefault = !filters.q && !filters.author && !filters.kind && !filters.from && !filters.to;
  const initial = isDefault ? await getAdminWishes({ status: filters.status }).catch(() => null) : null;
  return <WishesView initialFilters={filters} initial={initial} />;
}
