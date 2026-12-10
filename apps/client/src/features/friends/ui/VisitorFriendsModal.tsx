import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "@/languages";
import { api } from "@/shared/api";
import { showToast } from "@/shared/ui";
import type {
  FriendPerson,
  FriendRelation,
  VisitorFriendEntry,
} from "../model/types";
import { FriendsModalShell } from "./FriendsModalShell";
import { PersonList, type LoadStatus } from "./PersonList";
import { VisitorRow } from "./PersonRows";

interface VisitorFriendsModalProps {
  open: boolean;
  profileRef: string;
  ownerName: string;
  onClose: () => void;
  onOpenProfile: (person: FriendPerson) => void;
}

const PAGE = 50;
const personOfEntry = (entry: VisitorFriendEntry) => entry.user;

export function VisitorFriendsModal({
  open,
  profileRef,
  ownerName,
  onClose,
  onOpenProfile,
}: VisitorFriendsModalProps) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<VisitorFriendEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<LoadStatus>("loading");
  const active = useRef<{
    profileRef: string;
    cursor: string | null;
    loadingMore: boolean;
    pending: Set<string>;
  } | null>(null);

  const load = useCallback(async () => {
    if (!open) return;
    const scope = {
      profileRef,
      cursor: null as string | null,
      loadingMore: false,
      pending: new Set<string>(),
    };
    active.current = scope;
    setEntries([]);
    setTotal(0);
    setCursor(null);
    setStatus("loading");
    try {
      const page = await api.listProfileFriends(profileRef, { limit: PAGE });
      if (active.current !== scope) return;
      scope.cursor = page.nextCursor;
      setEntries(page.items);
      setTotal(page.total);
      setCursor(page.nextCursor);
      setStatus("ready");
    } catch {
      if (active.current === scope) setStatus("failed");
    }
  }, [open, profileRef]);

  useLayoutEffect(() => {
    if (!open) return;
    void load();
    return () => {
      active.current = null;
    };
  }, [open, load]);

  const loadMore = useCallback(async () => {
    const scope = active.current;
    if (
      !scope ||
      scope.profileRef !== profileRef ||
      !scope.cursor ||
      scope.loadingMore
    )
      return;
    scope.loadingMore = true;
    try {
      const page = await api.listProfileFriends(profileRef, {
        limit: PAGE,
        cursor: scope.cursor,
      });
      if (active.current !== scope) return;
      setEntries((current) => {
        const known = new Set(current.map((entry) => entry.user.id));
        return [
          ...current,
          ...page.items.filter((entry) => !known.has(entry.user.id)),
        ];
      });
      scope.cursor = page.nextCursor;
      setCursor(page.nextCursor);
    } catch {
      // Keep the cursor so the next scroll can retry.
    } finally {
      scope.loadingMore = false;
    }
  }, [profileRef]);

  const relate = useCallback((userId: string, friendship: FriendRelation) => {
    setEntries((current) =>
      current.map((entry) =>
        entry.user.id === userId ? { ...entry, friendship } : entry,
      ),
    );
  }, []);

  const act = useCallback(
    async (
      userId: string,
      before: FriendRelation,
      optimistic: FriendRelation,
      run: () => Promise<FriendRelation>,
    ) => {
      const scope = active.current;
      if (
        !scope ||
        scope.profileRef !== profileRef ||
        scope.pending.has(userId)
      ) {
        return;
      }
      scope.pending.add(userId);
      relate(userId, optimistic);
      try {
        const result = await run();
        if (active.current === scope) relate(userId, result);
      } catch {
        if (active.current !== scope) return;
        relate(userId, before);
        showToast(t("friends.action_failed"), "error");
      } finally {
        scope.pending.delete(userId);
      }
    },
    [profileRef, relate, t],
  );

  const add = useCallback(
    (userId: string) =>
      act(userId, "none", "sent", async () => {
        const answer = await api.sendFriendRequest(userId);
        return answer.status === "friends" ? "friends" : "sent";
      }),
    [act],
  );

  const accept = useCallback(
    (userId: string) =>
      act(userId, "received", "friends", async () => {
        await api.acceptFriendRequest(userId);
        return "friends";
      }),
    [act],
  );

  return (
    <FriendsModalShell
      open={open}
      onClose={onClose}
      title={t("friends.visitor_title", { name: ownerName })}
      count={total}
    >
      <PersonList
        items={entries}
        personOf={personOfEntry}
        renderRow={(entry) => (
          <VisitorRow
            key={entry.user.id}
            entry={entry}
            onAdd={add}
            onAccept={accept}
            onOpen={onOpenProfile}
          />
        )}
        status={status}
        hasMore={cursor !== null}
        onLoadMore={loadMore}
        onRetry={load}
        emptyTitle={t("friends.empty_visitor")}
        emptyText=""
      />
    </FriendsModalShell>
  );
}
