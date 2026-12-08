import { useEffect, useRef } from "react";
import { useTranslation } from "@/languages";
import { TOAST_PERSISTENT, UserAvatar, useToast } from "@/shared/ui";
import { personName, useFriendsStore } from "@/features/friends";
import { useJamStore } from "@/features/jam";
import { useNotificationsStore } from "../store/notificationsStore";

const toastId = (id: string) => `notification:${id}`;

/**
 * Puts the unread notifications into the app's toast deck as ordinary toasts that never time out.
 * Closing one (a swipe up, or Accept on a friend request) reads it; a notification read elsewhere
 * leaves the deck too.
 */
export function NotificationToastBridge() {
  const { t } = useTranslation();
  const { toast, dismiss } = useToast();
  const items = useNotificationsStore((state) => state.items);
  const incoming = useFriendsStore((state) => state.incoming);
  const shown = useRef(new Set<string>());

  useEffect(() => {
    const { close } = useNotificationsStore.getState();
    const { accept } = useFriendsStore.getState();
    const current = new Set(items.map((item) => item.id));
    for (const id of shown.current) {
      if (current.has(id)) continue;
      dismiss(toastId(id));
      shown.current.delete(id);
    }

    // oldest first, so the newest ends on top of the deck
    for (const notification of [...items].reverse()) {
      const { actor } = notification;
      const isFriendRequest = notification.kind === "friend_request";
      const isJamInvite = notification.kind === "jam_invite";
      const jamCode =
        isJamInvite && typeof notification.data?.code === "string"
          ? notification.data.code.trim().toUpperCase()
          : "";
      const pending =
        isFriendRequest &&
        incoming.some(
          (item) => item.entry.user.id === actor.id && !item.accepted,
        );

      const description = isJamInvite
        ? t("notifications.jam_invite_line")
        : isFriendRequest
          ? t("notifications.request_line")
          : t("notifications.accepted_line");

      const action =
        isJamInvite && jamCode
          ? {
              label: t("notifications.join_jam"),
              dismissOnClick: false,
              onClick: async () => {
                const jam = useJamStore.getState();
                const ok = await jam.joinJam(jamCode);
                if (ok) {
                  jam.openModal();
                  await close(notification.id);
                }
              },
            }
          : pending
            ? {
                label: t("friends.accept"),
                dismissOnClick: false,
                onClick: async () => {
                  if (await accept(actor.id)) await close(notification.id);
                },
              }
            : undefined;

      toast(personName(actor) || t("notifications.someone"), {
        id: toastId(notification.id),
        duration: TOAST_PERSISTENT,
        icon: <UserAvatar user={actor} size={20} className="border-0" />,
        description,
        // Keep the toast unread and available for retry if accepting/joining fails.
        action,
        onDismiss: () => void close(notification.id),
      });
      shown.current.add(notification.id);
    }
  }, [items, incoming, t, toast, dismiss]);

  return null;
}
