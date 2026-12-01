"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Ban, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { toast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { qk } from "@/lib/query-keys";
import type { ProfileData } from "@/lib/shared/contracts";

/**
 * Block / unblock an account (owner 2026-12-01, Google Play's user-generated-content rule). Blocking works both ways,
 * like Instagram: neither sees the other's stories or comments, they can't follow or message each other, and any
 * follow between them ends. Every cached list is refreshed so their stories leave the feeds at once.
 */
export function useBlockUser(username: string, onDone?: (blocked: boolean) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (block: boolean) => (block ? api.block(username) : api.unblock(username)),
    onSuccess: ({ blocked }) => {
      queryClient.setQueryData<ProfileData>(qk.profile(username), (data) =>
        data ? { ...data, viewer: { ...data.viewer, blocked, follows: blocked ? false : data.viewer.follows } } : data,
      );
      void queryClient.invalidateQueries();
      toast.success(blocked ? `@${username} is blocked` : `@${username} is unblocked`, {
        description: blocked
          ? "You won't see their stories or comments, and you can't message each other."
          : "Their stories and comments can show up for you again.",
      });
      onDone?.(blocked);
    },
    onError: (error) => toast.error("Couldn't do that", { description: errorMessage(error) }),
  });
}

export type BlockConfirmProps = {
  username: string;
  /** "block" asks before blocking; "unblock" before unblocking. null = closed. */
  action: "block" | "unblock" | null;
  onClose: () => void;
  onDone?: (blocked: boolean) => void;
};

/** The confirm step before blocking or unblocking — says plainly what changes. */
export function BlockConfirm({ username, action, onClose, onDone }: BlockConfirmProps) {
  const mutation = useBlockUser(username, onDone);
  const busy = mutation.isPending;
  const block = action === "block";
  return (
    <Modal
      open={action !== null}
      onOpenChange={(open) => !busy && !open && onClose()}
      title={block ? `Block @${username}?` : `Unblock @${username}?`}
      description={
        block
          ? "They won't see your stories or comments and can't follow or message you. You won't see theirs either. They aren't told you blocked them."
          : "You'll both be able to see each other's stories and comments again. Follows don't come back on their own."
      }
      size="sm"
      dismissible={!busy}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            leftIcon={block ? <Ban aria-hidden /> : <Undo2 aria-hidden />}
            loading={busy}
            onClick={() => mutation.mutate(block, { onSettled: onClose })}
          >
            {block ? "Block" : "Unblock"}
          </Button>
        </>
      }
    />
  );
}
