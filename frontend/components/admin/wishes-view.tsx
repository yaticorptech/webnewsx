"use client";

import { CalendarClock, Cake, Ellipsis, Eye, EyeOff, History, MapPin, MessageCircleHeart, SlidersHorizontal, Trash2 } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import { WishArt } from "@/components/wishes/wish-card";
import { Button } from "@/components/ui/button";
import { DropdownMenu, type DropdownItem } from "@/components/ui/dropdown-menu";
import { Modal } from "@/components/ui/modal";
import { PulseDot } from "@/components/ui/pulse-dot";
import { api } from "@/lib/api";
import { qk } from "@/lib/query-keys";
import type { AdminWishRow, AdminWishStatus, AdminWishStatusFilter, AdminWishesQuery, Page, WishKind } from "@/lib/shared/contracts";
import { cn } from "@/lib/utils";
import { ActionDialog } from "./action-dialog";
import { Chip } from "./chips";
import { ListEmpty, ListError, ListLoading, LiveCount, LoadMore, SearchBox, Segmented, SelectFilter, TextFilter } from "./list-parts";
import { deskPersonHref } from "./nav";
import { SectionHeader } from "./section-header";
import { filtersKey, useUrlFilters } from "./url-state";
import { useDeskAction } from "./use-desk-action";
import { patchLists, useDeskList } from "./use-desk-list";
import { useUndo } from "./use-story-actions";

export type WishFilters = {
  status?: AdminWishStatusFilter;
  kind?: WishKind;
  q?: string;
  author?: string;
  from?: string;
  to?: string;
};

const STATUS_OPTIONS = [
  { value: "all", label: "All" },
  { value: "live", label: "Live" },
  { value: "scheduled", label: "Scheduled" },
  { value: "hidden", label: "Hidden" },
] as const satisfies readonly { value: AdminWishStatusFilter; label: string }[];

const KIND_OPTIONS = [
  { value: "", label: "Birthdays & invitations" },
  { value: "birthday", label: "Birthday wishes" },
  { value: "invitation", label: "Invitations" },
];

const KIND_LABEL: Record<WishKind, string> = { birthday: "Birthday", invitation: "Invitation" };

/** The API's `to` is exclusive; the date picker means "up to and including that day". */
function toQuery(filters: WishFilters): AdminWishesQuery {
  const { to, ...rest } = filters;
  let exclusiveTo: string | undefined;
  if (to) {
    const day = new Date(`${to}T00:00:00Z`);
    if (!Number.isNaN(day.getTime())) exclusiveTo = new Date(day.getTime() + 86_400_000).toISOString().slice(0, 10);
  }
  return { ...rest, to: exclusiveTo };
}

const WISHES = ["admin", "wishes"] as const;
const nameOf = (w: AdminWishRow) => w.title.trim() || (w.kind === "birthday" ? "Birthday post" : "Invitation");
const quoted = (w: AdminWishRow) => `“${nameOf(w)}”`;
const patchWish = (client: Parameters<typeof patchLists>[0], id: string, update: (w: AdminWishRow) => AdminWishRow | null) =>
  patchLists<AdminWishRow>(client, WISHES, (w) => w.id === id, update);

/** Hide ⇄ unhide (with Undo) and delete, optimistic like the Stories screen. */
function useWishActions() {
  const undo = useUndo();
  const hide = useDeskAction({
    run: ({ wish, reason }: { wish: AdminWishRow; reason: string }) => api.admin.hideWish(wish.id, reason),
    optimistic: (c, { wish, reason }) => patchWish(c, wish.id, (w) => ({ ...w, status: "hidden", hiddenReason: reason })),
    success: (_r, { wish }) => ({
      title: "Post hidden",
      description: `${quoted(wish)} is off the feed and the member's profile.`,
      action: { label: "Undo", onClick: () => void undo(() => api.admin.unhideWish(wish.id), "Post is visible again") },
    }),
    errorTitle: "Couldn't hide the post",
  });
  const unhide = useDeskAction({
    run: ({ wish }: { wish: AdminWishRow }) => api.admin.unhideWish(wish.id),
    optimistic: (c, { wish }) => patchWish(c, wish.id, (w) => ({ ...w, status: w.scheduledAt ? "scheduled" : "live", hiddenReason: null })),
    success: (_r, { wish }) => ({
      title: "Post visible again",
      description: `${quoted(wish)} is back in the feed.`,
      action: {
        label: "Undo",
        onClick: () => void undo(() => api.admin.hideWish(wish.id, wish.hiddenReason || "Hidden by the Editor Desk"), "Post hidden again"),
      },
    }),
    errorTitle: "Couldn't restore the post",
  });
  const remove = useDeskAction({
    run: ({ wish, reason }: { wish: AdminWishRow; reason: string }) => api.admin.deleteWish(wish.id, reason || undefined),
    optimistic: (c, { wish }) => patchWish(c, wish.id, () => null),
    success: (_r, { wish }) => ({ title: "Post deleted", description: `${quoted(wish)} is gone for good.` }),
    errorTitle: "Couldn't delete the post",
  });
  return { hide, unhide, remove };
}

type Pending = { kind: "hide" | "delete"; wish: AdminWishRow };

/** Birthday wishes and invitations members post (owner 2026-12-14): search, filters, preview, hide / delete. */
export function WishesView({ initialFilters, initial }: { initialFilters: WishFilters; initial: Page<AdminWishRow> | null }) {
  const [filters, setFilters] = useUrlFilters<WishFilters>(initialFilters, { status: "all" });
  const [initialKey] = useState(() => filtersKey(initialFilters));
  const key = filtersKey(filters);
  const list = useDeskList({
    queryKey: qk.adminWishes(filters),
    fetchPage: (cursor, signal) => api.admin.wishes({ ...toQuery(filters), cursor }, signal),
    initial: key === initialKey ? initial : null,
  });
  const actions = useWishActions();
  const [preview, setPreview] = useState<AdminWishRow | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const advancedCount = [filters.kind, filters.author, filters.from, filters.to].filter(Boolean).length;
  const [showAdvanced, setShowAdvanced] = useState(advancedCount > 0);

  const menuFor = (wish: AdminWishRow): DropdownItem[] => [
    { label: "Preview", icon: <Eye aria-hidden />, onSelect: () => setPreview(wish) },
    wish.status === "hidden"
      ? { label: "Unhide", icon: <Eye aria-hidden />, onSelect: () => actions.unhide.mutate({ wish }) }
      : { label: "Hide from feed…", icon: <EyeOff aria-hidden />, onSelect: () => setPending({ kind: "hide", wish }) },
    { label: "History", icon: <History aria-hidden />, href: `/admin/audit?target=${wish.id}` },
    { type: "separator" },
    { label: "Delete permanently…", icon: <Trash2 aria-hidden />, danger: true, onSelect: () => setPending({ kind: "delete", wish }) },
  ];

  const items = list.items;
  const filtered = key !== filtersKey({ status: "all" });
  const handlers = { onRead: setPreview, onHide: (wish: AdminWishRow) => setPending({ kind: "hide", wish }), onUnhide: (wish: AdminWishRow) => actions.unhide.mutate({ wish }), menuFor };

  return (
    <div className="animate-fade-up flex flex-col gap-8">
      <SectionHeader
        title="Birthday posts"
        description="Every birthday wish and invitation members post. Hide what breaks the rules, or delete it for good."
      />

      <section aria-label="All birthday posts" className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <Segmented label="Post status" options={STATUS_OPTIONS} value={filters.status ?? "all"} onChange={(status) => setFilters({ status })} />
          <div className="flex items-center gap-2">
            <SearchBox label="Search posts by name, message or venue" placeholder="Search name or message" value={filters.q ?? ""} onSearch={(q) => setFilters({ q })} />
            <Button
              variant={showAdvanced ? "secondary" : "outline"}
              size="md"
              aria-expanded={showAdvanced}
              aria-controls="wish-filters"
              leftIcon={<SlidersHorizontal aria-hidden />}
              onClick={() => setShowAdvanced((v) => !v)}
              className="shrink-0 px-4"
            >
              <span className="max-sm:sr-only">Filters</span>
              {advancedCount > 0 && <span className="rounded-full bg-brand px-1.5 text-[0.6875rem] text-brand-contrast">{advancedCount}</span>}
            </Button>
          </div>
        </div>

        <AnimatePresence initial={false}>
          {showAdvanced && (
            <motion.div
              id="wish-filters"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.22, ease: [0.2, 0.8, 0.2, 1] }}
              className="overflow-hidden"
            >
              <div className="card grid grid-cols-1 gap-3 p-4 min-[480px]:grid-cols-2 lg:grid-cols-[1fr_1fr_auto_auto_auto]">
                <SelectFilter
                  label="Type"
                  value={filters.kind ?? ""}
                  options={KIND_OPTIONS}
                  onChange={(kind) => setFilters({ kind: (kind || undefined) as WishKind | undefined })}
                />
                <TextFilter label="Posted by" placeholder="username" value={filters.author ?? ""} onCommit={(author) => setFilters({ author })} />
                <TextFilter label="From" type="date" value={filters.from ?? ""} onCommit={(from) => setFilters({ from })} />
                <TextFilter label="To" type="date" value={filters.to ?? ""} onCommit={(to) => setFilters({ to })} />
                <div className="flex items-end">
                  <Button
                    variant="ghost"
                    onClick={() => setFilters({ kind: undefined, author: undefined, from: undefined, to: undefined })}
                    disabled={advancedCount === 0}
                  >
                    Clear
                  </Button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <LiveCount>{list.isSuccess ? `${items.length}${list.hasNextPage ? "+" : ""} posts` : ""}</LiveCount>

        {list.isPending ? (
          <ListLoading label="Loading birthday posts" />
        ) : list.isError && items.length === 0 ? (
          <ListError message="The birthday posts didn't load." onRetry={() => void list.refetch()} />
        ) : items.length === 0 ? (
          <ListEmpty
            icon={<Cake aria-hidden />}
            title={filtered ? "No posts match" : "No birthday posts yet"}
            description={filtered ? "Try another status, a shorter search or clear the filters." : "Birthday wishes and invitations appear here as soon as members post them."}
          />
        ) : (
          <DayGroups wishes={items} {...handlers} />
        )}
        <LoadMore hasMore={Boolean(list.hasNextPage)} loading={list.isFetchingNextPage} onLoad={() => void list.fetchNextPage()} />
      </section>

      <WishPreview
        wish={preview}
        onOpenChange={(open) => !open && setPreview(null)}
        actions={
          preview?.status === "hidden" ? (
            <Button
              variant="secondary"
              leftIcon={<Eye aria-hidden />}
              onClick={() => {
                actions.unhide.mutate({ wish: preview });
                setPreview(null);
              }}
            >
              Unhide
            </Button>
          ) : preview ? (
            <Button
              variant="secondary"
              leftIcon={<EyeOff aria-hidden />}
              onClick={() => {
                setPending({ kind: "hide", wish: preview });
                setPreview(null);
              }}
            >
              Hide from feed
            </Button>
          ) : null
        }
      />

      <ActionDialog
        open={pending?.kind === "hide"}
        onOpenChange={(open) => !open && setPending(null)}
        title="Hide this post?"
        description="It disappears from the Home feed and the member's profile right away. You can undo this."
        confirmLabel="Hide post"
        confirmIcon={<EyeOff aria-hidden />}
        note={{ label: "Reason", placeholder: "e.g. Not a real birthday, offensive photo, spam…", required: true, requiredMessage: "Give a reason", maxLength: 500 }}
        onConfirm={async (reason) => {
          if (pending) await actions.hide.mutateAsync({ wish: pending.wish, reason });
        }}
      >
        {pending && <WishSummary wish={pending.wish} />}
      </ActionDialog>

      <ActionDialog
        open={pending?.kind === "delete"}
        onOpenChange={(open) => !open && setPending(null)}
        title="Delete this post permanently?"
        description="The post, its photo and its wishes are removed for good. This can't be undone."
        confirmLabel="Delete permanently"
        confirmIcon={<Trash2 aria-hidden />}
        note={{ label: "Reason (kept in the audit log)", maxLength: 500 }}
        onConfirm={async (reason) => {
          if (pending) await actions.remove.mutateAsync({ wish: pending.wish, reason });
        }}
      >
        {pending && <WishSummary wish={pending.wish} />}
      </ActionDialog>
    </div>
  );
}

/* ─────────────── Parts ─────────────── */

const STATUS_CHIP: Record<AdminWishStatus, { label: string; tone: "live" | "neutral" | "soft"; icon: ReactNode }> = {
  live: { label: "Live", tone: "live", icon: <PulseDot size="xs" tone="success" pulse={false} /> },
  scheduled: { label: "Scheduled", tone: "soft", icon: <CalendarClock aria-hidden /> },
  hidden: { label: "Hidden", tone: "neutral", icon: <EyeOff aria-hidden /> },
};

function WishStatusChip({ status }: { status: AdminWishStatus }) {
  const meta = STATUS_CHIP[status];
  return (
    <Chip tone={meta.tone} icon={meta.icon}>
      {meta.label}
    </Chip>
  );
}

function Thumb({ wish, className }: { wish: AdminWishRow; className?: string }) {
  return (
    <div className={cn("flex h-14 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md bg-surface-2", className)}>
      <WishArt data={wish} className="h-full w-auto" />
    </div>
  );
}

/** The post as the dialogs show it: picture, name and who posted it. */
function WishSummary({ wish }: { wish: AdminWishRow }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-surface-2 p-3">
      <Thumb wish={wish} />
      <div className="min-w-0">
        <p className="truncate font-semibold text-ink">{nameOf(wish)}</p>
        <p className="text-xs text-muted">
          {KIND_LABEL[wish.kind]} · @{wish.author.username}
        </p>
      </div>
    </div>
  );
}

const IST_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });
const DAY_TITLE = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "short" });
const WHEN = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });

function dayTitle(key: string): string {
  if (key === IST_DAY.format(new Date())) return "Today";
  if (key === IST_DAY.format(new Date(Date.now() - 86_400_000))) return "Yesterday";
  return DAY_TITLE.format(new Date(`${key}T12:00:00+05:30`));
}

const ROW_BUTTON = "inline-flex h-8 items-center justify-center rounded-md border px-3 text-xs font-semibold transition-colors";

type RowHandlers = {
  onRead: (wish: AdminWishRow) => void;
  onHide: (wish: AdminWishRow) => void;
  onUnhide: (wish: AdminWishRow) => void;
  menuFor: (wish: AdminWishRow) => DropdownItem[];
};

function RowActions({ wish, onRead, onHide, onUnhide, menuFor, className }: RowHandlers & { wish: AdminWishRow; className?: string }) {
  return (
    <div className={cn("flex items-center gap-2", className)}>
      <button type="button" onClick={() => onRead(wish)} className={cn(ROW_BUTTON, "border-brand/40 text-brand hover:bg-tint")}>
        Preview
      </button>
      {wish.status === "hidden" ? (
        <button type="button" onClick={() => onUnhide(wish)} className={cn(ROW_BUTTON, "border-[#bfe3c8] text-[#1f7a3d] hover:bg-[#f1faf3]")}>
          Unhide
        </button>
      ) : (
        <button type="button" onClick={() => onHide(wish)} className={cn(ROW_BUTTON, "border-[#f1d9a6] text-[#9a6200] hover:bg-[#fff8ea]")}>
          Hide
        </button>
      )}
      <DropdownMenu
        label={`More for ${quoted(wish)}`}
        trigger={<Ellipsis aria-hidden className="size-4" />}
        triggerClassName={cn(ROW_BUTTON, "w-9 border-border px-0 text-muted hover:text-ink")}
        items={menuFor(wish)}
        floating
      />
    </div>
  );
}

function WishTitle({ wish, onRead }: { wish: AdminWishRow; onRead: (wish: AdminWishRow) => void }) {
  return (
    <div className="min-w-0">
      <button type="button" onClick={() => onRead(wish)} className="block max-w-full truncate text-left font-medium text-ink hover:text-brand">
        {nameOf(wish)}
      </button>
      {wish.message && <p className="truncate text-xs text-muted">{wish.message}</p>}
      {wish.status === "hidden" && wish.hiddenReason && <p className="truncate text-xs text-brand">Hidden: {wish.hiddenReason}</p>}
    </div>
  );
}

function DayGroups({ wishes, ...handlers }: RowHandlers & { wishes: AdminWishRow[] }) {
  const days: { key: string; wishes: AdminWishRow[] }[] = [];
  for (const wish of wishes) {
    const key = IST_DAY.format(new Date(wish.createdAt));
    const day = days[days.length - 1];
    if (day?.key === key) day.wishes.push(wish);
    else days.push({ key, wishes: [wish] });
  }
  return (
    <div className="flex flex-col gap-8">
      {days.map((day) => (
        <section key={day.key} aria-label={dayTitle(day.key)} className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <h3 className="font-serif text-xl font-semibold text-ink">{dayTitle(day.key)}</h3>
            <span className="rounded-full bg-tint px-2.5 py-0.5 text-xs font-medium text-brand">
              {day.wishes.length} {day.wishes.length === 1 ? "post" : "posts"}
            </span>
            <span aria-hidden className="h-px flex-1 bg-border" />
          </div>
          {/* Phones: one stacked card per post. */}
          <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface shadow-[0_1px_2px_rgb(16_24_40/0.04)] md:hidden">
            {day.wishes.map((wish) => (
              <li key={wish.id} className="flex flex-col gap-2.5 px-4 py-3.5">
                <div className="flex items-start gap-3">
                  <button type="button" onClick={() => handlers.onRead(wish)} aria-label={`Preview ${quoted(wish)}`}>
                    <Thumb wish={wish} className="h-16 w-20" />
                  </button>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex items-start justify-between gap-2">
                      <WishTitle wish={wish} onRead={handlers.onRead} />
                      <WishStatusChip status={wish.status} />
                    </div>
                    <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted">
                      <span>{KIND_LABEL[wish.kind]}</span>
                      <span aria-hidden>·</span>
                      <Link href={deskPersonHref(wish.author.username)} className="hover:text-brand">
                        {wish.author.name}
                      </Link>
                      <span aria-hidden>·</span>
                      <span className="tabular-nums">{WHEN.format(new Date(wish.createdAt))}</span>
                    </p>
                  </div>
                </div>
                <RowActions wish={wish} {...handlers} className="flex-wrap" />
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto rounded-xl border border-border bg-surface shadow-[0_1px_2px_rgb(16_24_40/0.04)] md:block">
            <table className="w-full min-w-[60rem] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border">
                  {["Post", "Type", "Posted by", "Date & time", "Wishes", "Status", ""].map((head) => (
                    <th key={head} scope="col" className="whitespace-nowrap px-4 py-3 text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-muted">
                      {head || <span className="sr-only">Actions</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {day.wishes.map((wish) => (
                  <tr key={wish.id} className="transition-colors hover:bg-[#fafafa]">
                    <td className="max-w-0 px-4 py-3 md:w-full">
                      <div className="flex items-center gap-3">
                        <button type="button" onClick={() => handlers.onRead(wish)} aria-label={`Preview ${quoted(wish)}`} className="shrink-0">
                          <Thumb wish={wish} />
                        </button>
                        <WishTitle wish={wish} onRead={handlers.onRead} />
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-muted">{KIND_LABEL[wish.kind]}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-muted">
                      <Link href={deskPersonHref(wish.author.username)} className="hover:text-brand">
                        {wish.author.name}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-muted tabular-nums">
                      {WHEN.format(new Date(wish.createdAt))}
                      {wish.status === "scheduled" && wish.scheduledAt && <span className="block text-xs text-brand">Shows {WHEN.format(new Date(wish.scheduledAt))}</span>}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-muted tabular-nums">{wish.commentCount}</td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <WishStatusChip status={wish.status} />
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <RowActions wish={wish} {...handlers} className="justify-end" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}

/** The post as members see it, with everything the desk needs beside it. */
function WishPreview({ wish, onOpenChange, actions }: { wish: AdminWishRow | null; onOpenChange: (open: boolean) => void; actions?: ReactNode }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      open={wish !== null}
      onOpenChange={onOpenChange}
      title={wish ? nameOf(wish) : "Birthday post"}
      hideHeader
      size="lg"
      initialFocus={closeRef}
      footer={
        <>
          <Button ref={closeRef} variant="ghost" onClick={() => onOpenChange(false)} className="sm:mr-auto">
            Close
          </Button>
          {actions}
        </>
      }
    >
      {wish && (
        <div className="flex flex-col gap-5">
          <div className="flex justify-center rounded-xl bg-surface-2 p-3">
            <div className="h-[min(22rem,55vh)]">
              <WishArt data={wish} className="h-full w-auto rounded-lg" />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <WishStatusChip status={wish.status} />
            <Chip tone="muted" icon={<Cake aria-hidden />}>
              {KIND_LABEL[wish.kind]}
            </Chip>
          </div>
          <div className="flex flex-col gap-1">
            <h2 className="font-serif text-2xl font-semibold text-ink">{nameOf(wish)}</h2>
            {wish.message && <p className="whitespace-pre-line text-ink-2">{wish.message}</p>}
          </div>
          {wish.status === "hidden" && wish.hiddenReason && (
            <p className="rounded-lg bg-tint px-3 py-2 text-sm text-brand-strong">Hidden by the desk: {wish.hiddenReason}</p>
          )}
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
            <Detail label="Posted by">
              <Link href={deskPersonHref(wish.author.username)} className="font-medium text-ink hover:text-brand">
                {wish.author.name} <span className="text-muted">@{wish.author.username}</span>
              </Link>
            </Detail>
            <Detail label="Posted">{WHEN.format(new Date(wish.createdAt))}</Detail>
            {wish.scheduledAt && <Detail label="Shows in the feed">{WHEN.format(new Date(wish.scheduledAt))}</Detail>}
            {wish.eventAt && (
              <Detail label="Event">
                <span className="inline-flex items-center gap-1.5">
                  <CalendarClock aria-hidden className="size-3.5 text-muted" />
                  {WHEN.format(new Date(wish.eventAt))}
                </span>
              </Detail>
            )}
            {wish.venue && (
              <Detail label="Venue">
                <span className="inline-flex items-center gap-1.5">
                  <MapPin aria-hidden className="size-3.5 text-muted" />
                  {wish.venue}
                </span>
              </Detail>
            )}
            <Detail label="Wishes received">
              <span className="inline-flex items-center gap-1.5">
                <MessageCircleHeart aria-hidden className="size-3.5 text-muted" />
                {wish.commentCount}
              </span>
            </Detail>
          </dl>
          {wish.comments.length > 0 && (
            <ul className="flex flex-col gap-2 border-t border-border pt-4">
              {wish.comments.map((comment) => (
                <li key={comment.id} className="text-sm">
                  <span className="font-medium text-ink">{comment.author.name}</span> <span className="text-ink-2">{comment.body}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-muted">{label}</dt>
      <dd className="text-ink">{children}</dd>
    </div>
  );
}
