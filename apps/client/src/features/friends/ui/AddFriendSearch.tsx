import { useEffect, useMemo, useState } from "react";
import { CloseLine, SearchLine } from "@mingcute/react";
import UserPlusIcon from "~icons/ph/user-plus-bold";
import UserCheckIcon from "~icons/ph/user-check-bold";
import ClockIcon from "~icons/ph/clock-bold";
import CheckIcon from "~icons/ph/check-bold";
import { useTranslation } from "@/languages";
import { api, ApiError, type PublicProfileSearchItem } from "@/shared/api";
import { cn } from "@/shared/lib";
import { ScrollableText, showToast, UserAvatar } from "@/shared/ui";
import { useAuthStore } from "@/features/auth";
import type { FriendPerson } from "../model/types";
import { useFriendsStore } from "../store/useFriendsStore";
import { personName } from "./PersonRows";

const USERNAME_RE = /^[a-z0-9_]{3,30}$/;

const PILL_CLASS =
  "inline-flex h-8 shrink-0 cursor-pointer items-center gap-[6px] rounded-full border-0 px-3 text-label font-[600] transition-[background-color,opacity,transform] duration-150 ease-out active:scale-[0.97] disabled:cursor-default disabled:opacity-50";

interface AddFriendSearchProps {
  query: string;
  onQueryChange: (value: string) => void;
  onOpenProfile: (person: FriendPerson) => void;
  onChanged: () => void;
}

export function AddFriendSearchBar({
  query,
  onQueryChange,
}: {
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="relative mt-3 flex items-center rounded-[12px] bg-fill-subtle px-3 transition-colors duration-150 focus-within:bg-fill">
      <SearchLine size={16} className="shrink-0 text-text-tertiary" />
      <input
        type="text"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder={t("friends.search_placeholder")}
        aria-label={t("friends.search_placeholder")}
        autoCapitalize="off"
        spellCheck={false}
        className="h-9 w-full min-w-0 border-0 bg-transparent px-2 text-body font-[500] text-text-primary outline-none placeholder:text-text-tertiary"
      />
      {query ? (
        <button
          type="button"
          onClick={() => onQueryChange("")}
          aria-label={t("common.clear")}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-text-tertiary transition-colors hover:bg-fill-hover hover:text-text-primary"
        >
          <CloseLine size={14} />
        </button>
      ) : null}
    </div>
  );
}

export function AddFriendResults({
  query,
  onOpenProfile,
  onChanged,
}: Omit<AddFriendSearchProps, "onQueryChange">) {
  const { t } = useTranslation();
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const currentUsername = useAuthStore(
    (s) => s.user?.username?.toLowerCase() ?? null,
  );
  const friends = useFriendsStore((s) => s.friends);
  const incoming = useFriendsStore((s) => s.incoming);
  const outgoing = useFriendsStore((s) => s.outgoing);
  const accept = useFriendsStore((s) => s.accept);
  const cancel = useFriendsStore((s) => s.cancel);

  const [results, setResults] = useState<PublicProfileSearchItem[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "failed">(
    "idle",
  );
  const [sendingIds, setSendingIds] = useState<Set<string>>(() => new Set());
  const [sentIds, setSentIds] = useState<Set<string>>(() => new Set());

  const clean = query.trim().replace(/^@/, "");
  const cleanLower = clean.toLowerCase();

  useEffect(() => {
    if (!clean) {
      setResults([]);
      setStatus("idle");
      return;
    }
    let alive = true;
    setStatus("loading");
    const timer = window.setTimeout(() => {
      void api
        .searchProfiles(clean, 12)
        .then((res) => {
          if (!alive) return;
          const items = (res.items ?? []).filter(
            (item) => item.id !== currentUserId,
          );
          setResults(items);
          setStatus("ready");
        })
        .catch(() => {
          if (!alive) return;
          setStatus("failed");
        });
    }, 220);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [clean, currentUserId]);

  const friendIds = useMemo(
    () => new Set(friends.map((f) => f.user.id)),
    [friends],
  );
  const incomingIds = useMemo(
    () =>
      new Set(incoming.filter((i) => !i.accepted).map((i) => i.entry.user.id)),
    [incoming],
  );
  const outgoingIds = useMemo(
    () => new Set(outgoing.map((o) => o.user.id)),
    [outgoing],
  );

  const sendRequest = async (target: string, label?: string) => {
    if (sendingIds.has(target)) return;
    setSendingIds((prev) => new Set(prev).add(target));
    try {
      const answer = await api.sendFriendRequest(target);
      setSentIds((prev) => new Set(prev).add(target));
      if (answer?.status === "friends") {
        showToast.checkmark(t("friends.now_friends"));
      } else {
        showToast.checkmark(
          label
            ? t("friends.request_sent_to", { name: label })
            : t("friends.request_sent"),
        );
      }
      await useFriendsStore.getState().load();
      onChanged();
    } catch (error) {
      if (error instanceof ApiError && error.code === "USER_NOT_FOUND") {
        showToast.error(t("friends.user_not_found"));
      } else if (
        error instanceof ApiError &&
        error.code === "CANNOT_ADD_SELF"
      ) {
        showToast.error(t("friends.cannot_add_self"));
      } else {
        showToast.error(t("friends.action_failed"));
      }
    } finally {
      setSendingIds((prev) => {
        const next = new Set(prev);
        next.delete(target);
        return next;
      });
    }
  };

  const hasExactMatch = results.some(
    (item) => item.username?.toLowerCase() === cleanLower,
  );
  const canSendDirect =
    status === "ready" &&
    USERNAME_RE.test(cleanLower) &&
    cleanLower !== currentUsername &&
    !hasExactMatch;

  return (
    <div className="mt-3 flex max-h-[340px] min-h-[160px] flex-col gap-1 overflow-y-auto pr-1">
      {status === "loading" ? (
        <div className="flex flex-col gap-1.5 py-1">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="flex h-14 items-center gap-3 rounded-item px-2"
            >
              <div className="size-10 shrink-0 animate-pulse rounded-full bg-fill" />
              <div className="flex flex-1 flex-col gap-1.5">
                <div className="h-3.5 w-28 animate-pulse rounded bg-fill" />
                <div className="h-3 w-20 animate-pulse rounded bg-fill-subtle" />
              </div>
              <div className="h-8 w-20 animate-pulse rounded-full bg-fill" />
            </div>
          ))}
        </div>
      ) : null}

      {status === "failed" ? (
        <div className="flex flex-col items-center justify-center gap-1 py-10 text-center">
          <span className="text-label font-[600] text-text-primary">
            {t("friends.search_failed")}
          </span>
        </div>
      ) : null}

      {status === "ready" && results.length === 0 && !canSendDirect ? (
        <div className="flex flex-col items-center justify-center gap-1 py-10 text-center">
          <span className="text-label font-[600] text-text-primary">
            {t("friends.no_results_title")}
          </span>
          <span className="text-caption text-text-tertiary">
            {t("friends.no_results_text")}
          </span>
        </div>
      ) : null}

      {status === "ready"
        ? results.map((person) => {
            const isFriend = friendIds.has(person.id);
            const isIncoming = incomingIds.has(person.id);
            const isOutgoing =
              outgoingIds.has(person.id) || sentIds.has(person.id);
            const busy = sendingIds.has(person.id);
            const display = personName(person);

            return (
              <div
                key={person.id}
                onClick={() => onOpenProfile(person)}
                className="flex h-14 shrink-0 cursor-pointer items-center gap-3 rounded-item px-2 transition-colors duration-150 hover:bg-fill-subtle"
              >
                <UserAvatar
                  user={person}
                  size={40}
                  className="shrink-0 border-0 bg-bg-panel"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-px">
                  <ScrollableText
                    text={display}
                    className="text-title leading-tight font-[600] text-text-primary"
                  />
                  {person.username ? (
                    <ScrollableText
                      text={`@${person.username}`}
                      className="text-body leading-tight font-[500] text-text-tertiary"
                    />
                  ) : null}
                </div>
                <div onClick={(e) => e.stopPropagation()}>
                  {isFriend ? (
                    <span
                      className={cn(
                        PILL_CLASS,
                        "cursor-default bg-fill text-text-secondary",
                      )}
                    >
                      <UserCheckIcon className="size-3.5" />
                      {t("friends.already_friends")}
                    </span>
                  ) : isIncoming ? (
                    <button
                      type="button"
                      onClick={() => void accept(person.id)}
                      className={cn(
                        PILL_CLASS,
                        "bg-accent-brand text-btn-primary-text hover:opacity-90",
                      )}
                    >
                      <CheckIcon className="size-3.5" />
                      {t("friends.accept")}
                    </button>
                  ) : isOutgoing ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSentIds((prev) => {
                          const next = new Set(prev);
                          next.delete(person.id);
                          return next;
                        });
                        void cancel(person.id);
                      }}
                      className={cn(
                        PILL_CLASS,
                        "bg-fill text-text-secondary hover:bg-fill-hover hover:text-text-primary",
                      )}
                    >
                      <ClockIcon className="size-3.5" />
                      {t("friends.request_pending")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void sendRequest(person.id, display)}
                      className={cn(
                        PILL_CLASS,
                        "bg-accent-brand text-btn-primary-text hover:opacity-90",
                      )}
                    >
                      <UserPlusIcon className="size-3.5" />
                      {t("friends.add")}
                    </button>
                  )}
                </div>
              </div>
            );
          })
        : null}

      {canSendDirect ? (
        <div className="mt-1 flex items-center justify-between gap-3 rounded-item bg-fill-subtle px-3 py-2.5">
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-label font-[600] text-text-primary">
              @{cleanLower}
            </span>
            <span className="text-caption text-text-tertiary">
              {t("friends.send_direct_hint")}
            </span>
          </div>
          <button
            type="button"
            disabled={sendingIds.has(cleanLower) || sentIds.has(cleanLower)}
            onClick={() => void sendRequest(cleanLower, `@${cleanLower}`)}
            className={cn(
              PILL_CLASS,
              sentIds.has(cleanLower)
                ? "bg-fill text-text-secondary"
                : "bg-accent-brand text-btn-primary-text hover:opacity-90",
            )}
          >
            {sentIds.has(cleanLower) ? (
              <>
                <ClockIcon className="size-3.5" />
                {t("friends.request_pending")}
              </>
            ) : (
              <>
                <UserPlusIcon className="size-3.5" />
                {t("friends.add")}
              </>
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
}
