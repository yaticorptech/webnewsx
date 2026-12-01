"use client";

import { useQuery } from "@tanstack/react-query";
import { Ban } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { BlockConfirm } from "@/components/follow/block-user";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorMessage } from "@/lib/api";
import { qk } from "@/lib/query-keys";

/**
 * Settings → Blocked accounts (owner 2026-12-01): everyone the viewer blocked, newest first, each with Unblock.
 * Blocking itself lives on the profile's ⋯ and a direct chat's ⋮.
 */
export function BlockedCard() {
  const blocked = useQuery({ queryKey: qk.blocked, queryFn: ({ signal }) => api.blocked(signal) });
  const [unblocking, setUnblocking] = useState<string | null>(null);
  const items = blocked.data?.items ?? [];

  return (
    <section aria-labelledby="settings-blocked" className="card px-5 py-6 sm:px-8">
      <div className="flex items-start gap-3">
        <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full bg-tint text-brand [&_svg]:size-5">
          <Ban />
        </span>
        <div className="min-w-0">
          <h2 id="settings-blocked" className="font-wide text-lg font-black text-ink">
            Blocked accounts
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            You don&rsquo;t see their stories or comments, and you can&rsquo;t follow or message each other. They aren&rsquo;t told.
          </p>
        </div>
      </div>

      <div className="mt-5">
        {blocked.isPending ? (
          <div className="flex flex-col gap-3">
            {[0, 1].map((key) => (
              <Skeleton key={key} className="h-14 w-full rounded-xl" />
            ))}
          </div>
        ) : blocked.isError ? (
          <p className="text-sm text-muted">Couldn&rsquo;t load the list. {errorMessage(blocked.error)}</p>
        ) : items.length === 0 ? (
          <p className="rounded-xl bg-surface-2 px-4 py-5 text-center text-sm text-muted">
            You haven&rsquo;t blocked anyone. To block someone, open their profile and tap ⋯ → Block.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {items.map((account) => (
              <li key={account.id} className="flex items-center gap-3 py-3">
                <Link href={`/${account.username}`} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg hover:opacity-85">
                  <Avatar src={account.image} name={account.name} size={44} decorative />
                  <span className="min-w-0">
                    <span className="block truncate text-[0.9375rem] font-bold text-ink">{account.name}</span>
                    <span className="block truncate text-xs text-muted">@{account.username}</span>
                  </span>
                </Link>
                <Button variant="outline" size="sm" onClick={() => setUnblocking(account.username)}>
                  Unblock
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {unblocking && <BlockConfirm username={unblocking} action="unblock" onClose={() => setUnblocking(null)} />}
    </section>
  );
}
