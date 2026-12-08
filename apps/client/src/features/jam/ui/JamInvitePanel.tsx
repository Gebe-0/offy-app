import { useEffect, useMemo, useState } from "react";
import { CloseLine, SearchLine } from "@mingcute/react";
import CheckIcon from "~icons/ph/check-bold";
import PaperPlaneTiltIcon from "~icons/ph/paper-plane-tilt-bold";
import UsersIcon from "~icons/ph/users-bold";
import { useTranslation } from "@/languages";
import { cn } from "@/shared/lib";
import { ScrollableText, showToast, UserAvatar } from "@/shared/ui";
import { personName, useFriendsStore } from "@/features/friends";
import type { JamParticipant } from "../types";

export const INVITE_PANEL_WIDTH = 340;

interface JamInvitePanelProps {
  code: string;
  participants: JamParticipant[];
  onInvite: (userId: string) => Promise<boolean>;
  onClose: () => void;
}

export function JamInvitePanel({
  code,
  participants,
  onInvite,
  onClose,
}: JamInvitePanelProps) {
  const { t } = useTranslation();
  const friends = useFriendsStore((s) => s.friends);
  const friendsStatus = useFriendsStore((s) => s.friendsStatus);
  const loadFriends = useFriendsStore((s) => s.load);

  const [query, setQuery] = useState("");
  const [invitingIds, setInvitingIds] = useState<Set<string>>(() => new Set());
  const [invitedIds, setInvitedIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    void loadFriends();
  }, [loadFriends]);

  useEffect(() => {
    setInvitedIds(new Set());
  }, [code]);

  const participantIds = useMemo(
    () => new Set(participants.map((p) => p.userId)),
    [participants],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/^@/, "");
    if (!q) return friends;
    return friends.filter((entry) => {
      const name = personName(entry.user).toLowerCase();
      const username = (entry.user.username ?? "").toLowerCase();
      return name.includes(q) || username.includes(q);
    });
  }, [friends, query]);

  const handleInvite = async (userId: string, name: string) => {
    if (invitingIds.has(userId) || invitedIds.has(userId)) return;
    setInvitingIds((prev) => new Set(prev).add(userId));
    try {
      const ok = await onInvite(userId);
      if (ok) {
        setInvitedIds((prev) => new Set(prev).add(userId));
        showToast.checkmark(t("jam.invite_sent_to", { name }));
      }
    } finally {
      setInvitingIds((prev) => {
        const next = new Set(prev);
        next.delete(userId);
        return next;
      });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col p-[18px]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-[8px] bg-fill text-text-primary">
            <UsersIcon className="size-4" />
          </span>
          <div className="flex min-w-0 flex-col">
            <h3 className="m-0 truncate text-[15px] leading-tight font-[700] text-text-primary">
              {t("jam.invite_friends")}
            </h3>
            <span className="truncate text-[11.5px] text-text-tertiary">
              {t("jam.invite_friends_hint")}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[8px] border-0 bg-transparent p-0 text-text-tertiary transition-colors hover:bg-fill hover:text-text-primary"
        >
          <CloseLine size={16} />
        </button>
      </div>

      {friends.length > 0 ? (
        <div className="relative mt-3 flex items-center rounded-[10px] bg-fill px-2.5 transition-colors focus-within:bg-fill-hover">
          <SearchLine size={15} className="shrink-0 text-text-tertiary" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("jam.search_friends")}
            aria-label={t("jam.search_friends")}
            className="h-8 w-full min-w-0 border-0 bg-transparent px-2 text-[13px] text-text-primary outline-none placeholder:text-text-tertiary"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label={t("common.clear")}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-text-tertiary hover:text-text-primary"
            >
              <CloseLine size={13} />
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="mt-3 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pr-0.5">
        {friendsStatus === "loading" && friends.length === 0 ? (
          <div className="flex flex-col gap-2 py-1">
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="flex h-12 items-center gap-2.5 rounded-[10px] px-2"
              >
                <div className="size-8 shrink-0 animate-pulse rounded-full bg-fill" />
                <div className="flex flex-1 flex-col gap-1">
                  <div className="h-3 w-24 animate-pulse rounded bg-fill" />
                  <div className="h-2.5 w-16 animate-pulse rounded bg-fill-subtle" />
                </div>
                <div className="h-7 w-18 animate-pulse rounded-full bg-fill" />
              </div>
            ))}
          </div>
        ) : friends.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-10 text-center">
            <span className="inline-flex size-10 items-center justify-center rounded-full bg-fill text-text-tertiary">
              <UsersIcon className="size-5" />
            </span>
            <span className="text-[13px] font-[600] text-text-primary">
              {t("jam.no_friends_title")}
            </span>
            <span className="text-[12px] text-text-tertiary leading-snug">
              {t("jam.no_friends_text")}
            </span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-1 items-center justify-center py-8 text-center text-[12.5px] text-text-tertiary">
            {t("friends.no_results_title")}
          </div>
        ) : (
          filtered.map((entry) => {
            const { user } = entry;
            const name = personName(user);
            const inRoom = participantIds.has(user.id);
            const invited = invitedIds.has(user.id);
            const busy = invitingIds.has(user.id);

            return (
              <div
                key={user.id}
                className="flex h-12 shrink-0 items-center gap-2.5 rounded-[10px] px-2 transition-colors hover:bg-fill"
              >
                <UserAvatar
                  user={user}
                  size={34}
                  className="shrink-0 border-0 bg-bg-panel"
                />
                <div className="flex min-w-0 flex-1 flex-col">
                  <ScrollableText
                    text={name}
                    className="text-[13px] leading-tight font-[600] text-text-primary"
                  />
                  {user.username ? (
                    <ScrollableText
                      text={`@${user.username}`}
                      className="text-[11.5px] leading-tight text-text-tertiary"
                    />
                  ) : null}
                </div>
                {inRoom ? (
                  <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 text-[11.5px] font-[600] text-emerald-400">
                    {t("jam.in_room")}
                  </span>
                ) : invited ? (
                  <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-fill-strong px-2.5 text-[11.5px] font-[600] text-text-secondary">
                    <CheckIcon className="size-3" />
                    {t("jam.invited")}
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleInvite(user.id, name)}
                    className={cn(
                      "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-accent-brand px-2.5 text-[11.5px] font-[600] text-btn-primary-text transition-opacity hover:opacity-90 active:scale-[0.97] disabled:cursor-default disabled:opacity-50",
                    )}
                  >
                    <PaperPlaneTiltIcon className="size-3" />
                    {t("jam.invite")}
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
