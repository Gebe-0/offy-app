import { create } from "zustand";
import {
  createTranslatorSync,
  getStoredLocale,
  type TFunction,
} from "@/languages";
import { getApiBaseUrl } from "@/shared/api/baseUrl";
import { getValidAccessToken, getAuthSession } from "@/shared/api/auth-session";
import {
  getServerTimeOffset,
  syncServerTime,
} from "@/shared/api/requestSigner";
import { toClientTrack } from "@/shared/api/track";
import { isLocalTrackId } from "@/shared/media/local/localTrackIds";
import pkg from "../../../../package.json";

async function jamFetch(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("X-Client-Version")) {
    headers.set("X-Client-Version", pkg.version);
  }
  const res = await fetch(url, {
    ...init,
    credentials: "include",
    headers,
  });
  const dateHeader = res.headers?.get?.("date");
  if (dateHeader) {
    try {
      syncServerTime(dateHeader);
    } catch {
      // ignore
    }
  }
  return res;
}
import { showToast } from "@/shared/ui";
import { playerEngine, playerRuntime } from "@/features/player";
import { usePlayerStore } from "@/features/player/store/playerStore";
import type { Track } from "@/shared/types";
import type {
  JamParticipant,
  JamRoomState,
  JamSyncEvent,
  JamTrack,
} from "../types";

const translate: TFunction = (key, vars) =>
  createTranslatorSync(getStoredLocale())(key, vars);

class JamActionError extends Error {
  constructor(readonly key: string) {
    super(key);
  }
}

const jamApiErrorKeys = new Map([
  ["JAM_CAPACITY_REACHED", "jam.capacity_reached"],
  ["JAM_NOT_FOUND", "jam.not_found"],
  ["JAM_ROOM_FULL", "jam.room_full"],
  ["NOT_IN_JAM", "jam.not_in_room"],
  ["GUEST_CONTROL_DISABLED", "jam.queue_add_disabled"],
  ["QUEUE_LIMIT_REACHED", "jam.queue_limit_reached"],
]);

async function getJamErrorKey(response: Response, fallback: string) {
  if (response.status === 401) return "jam.sign_in_required";
  const error = await response.json().catch(() => null);
  return jamApiErrorKeys.get(error?.code) ?? fallback;
}

function isClientTrack(track: JamTrack): track is Track {
  return typeof track.artists === "string";
}

// Jam rooms relay the track payload supplied by the other player.
function toJamClientTrack(track: JamTrack): Track {
  return isClientTrack(track) ? track : toClientTrack(track);
}

let activeEventSource: EventSource | null = null;
let pollIntervalTimer: ReturnType<typeof setInterval> | null = null;
let realtimeVersion = 0;
let roomVersion = 0;
let settingsPendingFor: number | null = null;
let isRemoteSyncing = false;
let lastSyncTimestamp = 0;

export interface JamState {
  code: string | null;
  isHost: boolean;
  isOpen: boolean;
  isConnecting: boolean;
  error: string | null;
  allowGuestControl: boolean;
  queue: Track[];
  participants: JamParticipant[];
  shareUrl: string | null;
  jamDeepLink: string | null;

  openModal: () => void;
  closeModal: () => void;
  createJam: () => Promise<void>;
  joinJam: (code: string) => Promise<boolean>;
  leaveJam: () => Promise<void>;
  updateSettings: (allowGuestControl: boolean) => Promise<void>;
  inviteFriend: (targetUserId: string) => Promise<boolean>;
  addToQueue: (track: Track) => Promise<void>;
  removeFromQueue: (trackId: string) => Promise<void>;
}

export const useJamStore = create<JamState>((set, get) => ({
  code: null,
  isHost: false,
  isOpen: false,
  isConnecting: false,
  error: null,
  allowGuestControl: true,
  queue: [],
  participants: [],
  shareUrl: null,
  jamDeepLink: null,

  openModal: () => set({ isOpen: true, error: null }),
  closeModal: () => set({ isOpen: false }),

  createJam: async () => {
    if (get().isConnecting) return;
    let version = roomVersion;
    set({ isConnecting: true, error: null });
    try {
      const token = await getValidAccessToken();
      if (roomVersion !== version) return;
      if (!token) {
        throw new JamActionError("jam.sign_in_required");
      }

      const currentPlayerState = usePlayerStore.getState();
      const rawCurrentTrack = currentPlayerState.currentTrack;
      const currentTrack =
        rawCurrentTrack && !isLocalTrackId(rawCurrentTrack.id)
          ? rawCurrentTrack
          : undefined;

      const res = await jamFetch(`${getApiBaseUrl()}/v1/jam/create`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          currentTrack,
          positionMs: currentPlayerState.positionMs,
          status: currentPlayerState.status,
          allowGuestControl: get().allowGuestControl,
        }),
      });

      if (!res.ok) {
        throw new JamActionError(
          await getJamErrorKey(res, "jam.create_failed"),
        );
      }

      const data = (await res.json()) as {
        ok: boolean;
        room: JamRoomState;
        jamUrl: string;
        shareUrl: string;
      };
      if (roomVersion !== version) return;
      version = ++roomVersion;
      playerEngine.setJamBridge({
        canControlPlayback: () => {
          const { isHost, allowGuestControl } = get();
          return isHost || allowGuestControl;
        },
        isHost: () => get().isHost,
        onSkipNext: () => {
          const { code, isHost, allowGuestControl } = get();
          const skipVersion = roomVersion;
          if (!code || isHost || !allowGuestControl) return;
          void getValidAccessToken().then((token) => {
            if (token && isCurrentRoom(code, skipVersion)) {
              void sendJamSync(code, token, {
                action: "SKIP_NEXT",
              });
            }
          });
        },
        onSkipPrevious: () => {
          const { code, isHost, allowGuestControl } = get();
          const skipVersion = roomVersion;
          if (!code || isHost || !allowGuestControl) return;
          void getValidAccessToken().then((token) => {
            if (token && isCurrentRoom(code, skipVersion)) {
              void sendJamSync(code, token, {
                action: "SKIP_PREV",
              });
            }
          });
        },
      });

      set({
        code: data.room.code,
        isHost: true,
        allowGuestControl: data.room.allowGuestControl ?? true,
        queue: (data.room.queue || []).map(toJamClientTrack),
        participants: data.room.participants,
        shareUrl: data.shareUrl,
        jamDeepLink: data.jamUrl,
        isConnecting: false,
        isOpen: true,
      });

      startRealtimeSync(data.room.code, token);

      showToast.checkmark(translate("jam.created", { code: data.room.code }));
    } catch (err: unknown) {
      if (roomVersion !== version) return;
      const msg = translate(
        err instanceof JamActionError ? err.key : "jam.create_failed",
      );
      set({ error: msg, isConnecting: false });
      showToast.error(msg);
    }
  },

  joinJam: async (rawCode: string) => {
    if (get().isConnecting) return false;
    let text = rawCode.trim();
    try {
      if (
        text.includes("://") ||
        text.startsWith("offy:") ||
        text.startsWith("http")
      ) {
        const u = new URL(text);
        const idParam = u.searchParams.get("id");
        if (idParam) {
          text = idParam;
        } else {
          const parts = u.pathname.split("/").filter(Boolean);
          if (parts.length > 0) {
            text = parts[parts.length - 1]!;
          }
        }
      }
    } catch {
      // ignore url error
    }
    const match =
      text.match(/([A-HJ-NP-Z2-9]{6})/i) || text.match(/([A-Z0-9]{6})/i);
    const cleanCode = (match ? match[1]! : text.replace(/[^A-Z0-9]/g, ""))
      .toUpperCase()
      .slice(0, 6);

    if (cleanCode.length !== 6) {
      set({ error: translate("jam.invalid_code") });
      return false;
    }

    if (get().code && get().code !== cleanCode) {
      await get().leaveJam();
    }

    let version = roomVersion;
    set({ isConnecting: true, error: null });
    try {
      const token = await getValidAccessToken();
      if (roomVersion !== version) return false;
      if (!token) {
        throw new JamActionError("jam.sign_in_required");
      }

      const res = await jamFetch(
        `${getApiBaseUrl()}/v1/jam/${cleanCode}/join`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );

      if (!res.ok) {
        throw new JamActionError(
          res.status === 404
            ? "jam.not_found"
            : await getJamErrorKey(res, "jam.join_failed"),
        );
      }

      const data = (await res.json()) as {
        ok: boolean;
        room: JamRoomState;
        jamUrl: string;
        shareUrl: string;
      };
      if (roomVersion !== version) return false;
      version = ++roomVersion;
      const currentUserId = getAuthSession()?.user.id;
      const isHost = Boolean(
        currentUserId && data.room.hostId === currentUserId,
      );

      playerEngine.setJamBridge({
        canControlPlayback: () => {
          const { isHost, allowGuestControl } = get();
          return isHost || allowGuestControl;
        },
        isHost: () => get().isHost,
        onSkipNext: () => {
          const { code, isHost, allowGuestControl } = get();
          const skipVersion = roomVersion;
          if (!code || isHost || !allowGuestControl) return;
          void getValidAccessToken().then((token) => {
            if (token && isCurrentRoom(code, skipVersion)) {
              void sendJamSync(code, token, {
                action: "SKIP_NEXT",
              });
            }
          });
        },
        onSkipPrevious: () => {
          const { code, isHost, allowGuestControl } = get();
          const skipVersion = roomVersion;
          if (!code || isHost || !allowGuestControl) return;
          void getValidAccessToken().then((token) => {
            if (token && isCurrentRoom(code, skipVersion)) {
              void sendJamSync(code, token, {
                action: "SKIP_PREV",
              });
            }
          });
        },
      });

      set({
        code: data.room.code,
        isHost,
        allowGuestControl: data.room.allowGuestControl ?? true,
        queue: (data.room.queue || []).map(toJamClientTrack),
        participants: data.room.participants,
        shareUrl: data.shareUrl,
        jamDeepLink: data.jamUrl,
        isConnecting: false,
        isOpen: true,
      });

      startRealtimeSync(data.room.code, token);

      // Sincroniza faixa inicial se o Host estiver tocando
      if (data.room.currentTrack && !isHost) {
        syncRemoteTrack(
          toJamClientTrack(data.room.currentTrack),
          data.room.status,
          data.room.positionMs,
          data.room.updatedAt,
        );
      }

      showToast.checkmark(translate("jam.joined", { code: cleanCode }));
      return true;
    } catch (err: unknown) {
      if (roomVersion !== version) return false;
      const msg = translate(
        err instanceof JamActionError ? err.key : "jam.join_failed",
      );
      set({ error: msg, isConnecting: false });
      showToast.error(msg);
      return false;
    }
  },

  updateSettings: async (allowGuestControl: boolean) => {
    const { code, isHost } = get();
    const version = roomVersion;
    if (!code || !isHost || settingsPendingFor === version) return;

    const isCurrentHost = () => isCurrentRoom(code, version) && get().isHost;
    settingsPendingFor = version;
    let previous: boolean | undefined;
    try {
      const token = await getValidAccessToken();
      if (!token || !isCurrentHost()) return;
      previous = get().allowGuestControl;
      if (previous === allowGuestControl) return;
      set({ allowGuestControl });

      const res = await jamFetch(`${getApiBaseUrl()}/v1/jam/${code}/settings`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ allowGuestControl }),
      });
      if (!isCurrentHost()) return;
      if (!res.ok) {
        throw new JamActionError("jam.settings_failed");
      }
      showToast.checkmark(
        translate(
          allowGuestControl
            ? "jam.guest_control_enabled"
            : "jam.guest_control_disabled",
        ),
      );
    } catch {
      if (!isCurrentHost()) return;
      if (
        previous !== undefined &&
        get().allowGuestControl === allowGuestControl
      ) {
        set({ allowGuestControl: previous });
      }
      showToast.error(translate("jam.settings_failed"));
    } finally {
      if (settingsPendingFor === version) settingsPendingFor = null;
    }
  },

  inviteFriend: async (targetUserId: string) => {
    const { code } = get();
    if (!code) return false;
    try {
      const token = await getValidAccessToken();
      if (!token) {
        showToast.error(translate("jam.sign_in_required"));
        return false;
      }
      const res = await jamFetch(`${getApiBaseUrl()}/v1/jam/${code}/invite`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ targetUserId }),
      });
      if (!res.ok) {
        const key = await getJamErrorKey(res, "jam.invite_failed");
        showToast.error(translate(key));
        return false;
      }
      return true;
    } catch {
      showToast.error(translate("jam.invite_failed"));
      return false;
    }
  },

  addToQueue: async (track: Track) => {
    const { code, isHost, allowGuestControl } = get();
    if (!code) return;
    if (isLocalTrackId(track.id)) {
      showToast.info(translate("jam.queue_add_failed"));
      return;
    }
    if (!isHost && !allowGuestControl) {
      showToast.info(translate("jam.queue_add_disabled"));
      return;
    }
    const version = roomVersion;
    try {
      const token = await getValidAccessToken();
      if (!token || !isCurrentRoom(code, version)) return;
      if (!get().isHost && !get().allowGuestControl) return;

      const res = await jamFetch(`${getApiBaseUrl()}/v1/jam/${code}/queue`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ track }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (!isCurrentRoom(code, version)) return;
        if (data.queue) {
          set({ queue: data.queue.map(toJamClientTrack) });
        }
        showToast.checkmark(translate("common.added_to_queue"));
      } else {
        const key = await getJamErrorKey(res, "jam.queue_add_failed");
        if (!isCurrentRoom(code, version)) return;
        showToast.error(translate(key));
      }
    } catch {
      if (isCurrentRoom(code, version)) {
        showToast.error(translate("jam.queue_add_connection_failed"));
      }
    }
  },

  removeFromQueue: async (trackId: string) => {
    const { code, isHost, allowGuestControl } = get();
    if (!code) return;
    if (!isHost && !allowGuestControl) {
      showToast.info(translate("jam.queue_manage_disabled"));
      return;
    }
    const version = roomVersion;
    try {
      const token = await getValidAccessToken();
      if (!token || !isCurrentRoom(code, version)) return;
      if (!get().isHost && !get().allowGuestControl) return;

      const res = await jamFetch(
        `${getApiBaseUrl()}/v1/jam/${code}/queue/${encodeURIComponent(trackId)}`,
        {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      );
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (!isCurrentRoom(code, version)) return;
        if (data.queue) {
          set({ queue: data.queue.map(toJamClientTrack) });
        }
      }
    } catch {
      // ignore
    }
  },

  leaveJam: async () => {
    const { code, isConnecting } = get();
    if (!code && !isConnecting) return;
    ++roomVersion;
    stopRealtimeSync();
    playerEngine?.setJamBridge?.(null);
    set({
      code: null,
      isHost: false,
      isConnecting: false,
      participants: [],
      queue: [],
      shareUrl: null,
      jamDeepLink: null,
      error: null,
    });
    showToast.info(translate("jam.left"));

    if (code) {
      try {
        const token = await getValidAccessToken();
        if (token && get().code !== code) {
          void jamFetch(`${getApiBaseUrl()}/v1/jam/${code}/leave`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({}),
          }).catch(() => undefined);
        }
      } catch {
        // ignore
      }
    }
  },
}));

function isCurrentRoom(code: string, version: number) {
  return roomVersion === version && useJamStore.getState().code === code;
}

let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let sseReconnectAttempts = 0;
const MAX_SSE_RECONNECT_ATTEMPTS = 6;

function stopRealtimeSync() {
  ++realtimeVersion;
  setRemoteSyncingState(false);
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (activeEventSource) {
    activeEventSource.close();
    activeEventSource = null;
  }
  if (pollIntervalTimer) {
    clearInterval(pollIntervalTimer);
    pollIntervalTimer = null;
  }
}

async function startRealtimeSync(code: string, token: string, attempt = 0) {
  if (useJamStore.getState().code !== code) return;
  stopRealtimeSync();
  sseReconnectAttempts = attempt;
  const version = realtimeVersion;
  const isCurrent = () =>
    version === realtimeVersion && useJamStore.getState().code === code;

  let sseUrl = `${getApiBaseUrl()}/v1/jam/${encodeURIComponent(code)}/events?token=${encodeURIComponent(token)}`;
  try {
    const ticketRes = await jamFetch(
      `${getApiBaseUrl()}/v1/jam/${encodeURIComponent(code)}/ticket`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    if (!isCurrent()) return;
    if (
      ticketRes.status === 404 ||
      ticketRes.status === 401 ||
      ticketRes.status === 402
    ) {
      void useJamStore.getState().leaveJam();
      if (ticketRes.status === 404) {
        showToast.info(translate("jam.expired"));
      }
      return;
    }
    if (ticketRes.ok) {
      const { ticket } = (await ticketRes.json()) as { ticket?: string };
      if (ticket) {
        sseUrl = `${getApiBaseUrl()}/v1/jam/${encodeURIComponent(code)}/events?ticket=${encodeURIComponent(ticket)}`;
      }
    }
  } catch {
    // Fallback para servidores antigos que ainda não expõem /ticket
  }

  if (!isCurrent()) return;
  const es = new EventSource(sseUrl);
  activeEventSource = es;

  // Estado inicial completo recebido ao conectar
  es.addEventListener("init", (e) => {
    if (!isCurrent()) return;
    sseReconnectAttempts = 0;
    try {
      const room = JSON.parse(e.data) as JamRoomState;
      const currentUserId = getAuthSession()?.user.id;
      const isHost = Boolean(currentUserId && room.hostId === currentUserId);

      useJamStore.setState({
        isHost,
        allowGuestControl: room.allowGuestControl ?? true,
        queue: (room.queue || []).map(toJamClientTrack),
        participants: room.participants,
      });

      if (room.currentTrack && !isHost) {
        syncRemoteTrack(
          toJamClientTrack(room.currentTrack),
          room.status,
          room.positionMs,
          room.updatedAt,
        );
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener("settings_updated", (e) => {
    if (!isCurrent()) return;
    try {
      const data = JSON.parse(e.data) as { allowGuestControl: boolean };
      useJamStore.setState({ allowGuestControl: data.allowGuestControl });
      showToast.info(
        translate(
          data.allowGuestControl
            ? "jam.guest_control_enabled"
            : "jam.guest_control_disabled",
        ),
      );
    } catch {
      // ignore
    }
  });

  es.addEventListener("queue_updated", (e) => {
    if (!isCurrent()) return;
    try {
      const data = JSON.parse(e.data) as { queue: JamTrack[] };
      useJamStore.setState({ queue: (data.queue || []).map(toJamClientTrack) });
    } catch {
      // ignore
    }
  });

  es.addEventListener("participant_joined", (e) => {
    if (!isCurrent()) return;
    try {
      const data = JSON.parse(e.data) as {
        user: JamParticipant;
        participants: JamParticipant[];
      };
      useJamStore.setState({ participants: data.participants });
      if (data.user.displayName) {
        showToast.checkmark(
          translate("jam.participant_joined", { name: data.user.displayName }),
        );
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener("participant_left", (e) => {
    if (!isCurrent()) return;
    try {
      const data = JSON.parse(e.data) as {
        userId: string;
        participants: JamParticipant[];
      };
      const previous = useJamStore.getState().participants;
      const leftUser = previous.find((p) => p.userId === data.userId);
      useJamStore.setState({ participants: data.participants });
      if (leftUser?.displayName) {
        showToast.info(
          translate("jam.participant_left", { name: leftUser.displayName }),
        );
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener("jam_closed", () => {
    if (!isCurrent()) return;
    ++roomVersion;
    stopRealtimeSync();
    playerEngine?.setJamBridge?.(null);
    useJamStore.setState({
      code: null,
      isHost: false,
      isConnecting: false,
      participants: [],
      queue: [],
      shareUrl: null,
      jamDeepLink: null,
    });
    showToast.info(translate("jam.closed"));
  });

  es.addEventListener("sync", (e) => {
    if (!isCurrent()) return;
    try {
      const event = JSON.parse(e.data) as JamSyncEvent;
      // Se quem enviou foi este próprio cliente, ignora
      handleRemoteSync(event);
    } catch {
      // ignore
    }
  });

  es.onerror = () => {
    // Se a conexão cair ou fechar, reconecta com backoff exponencial e limite máximo
    if (!isCurrent() || es.readyState !== EventSource.CLOSED) return;
    if (sseReconnectAttempts >= MAX_SSE_RECONNECT_ATTEMPTS) {
      void useJamStore.getState().leaveJam();
      return;
    }
    const nextAttempt = sseReconnectAttempts + 1;
    const delayMs =
      Math.min(30_000, 1_000 * 2 ** (nextAttempt - 1)) +
      Math.floor(Math.random() * 500);
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      if (!isCurrent()) return;
      void getValidAccessToken().then((freshToken) => {
        if (!isCurrent()) return;
        if (freshToken) {
          void startRealtimeSync(code, freshToken, nextAttempt);
        } else {
          void useJamStore.getState().leaveJam();
        }
      });
    }, delayMs);
  };

  // Polling de contingência a cada 4 segundos (garante consistência mesmo se a rede falhar)
  pollIntervalTimer = setInterval(async () => {
    if (!isCurrent() || useJamStore.getState().isHost) return;

    try {
      const accessToken = await getValidAccessToken();
      if (!isCurrent() || useJamStore.getState().isHost) return;
      const res = await jamFetch(`${getApiBaseUrl()}/v1/jam/${code}`, {
        headers: accessToken
          ? { Authorization: `Bearer ${accessToken}` }
          : undefined,
      });
      if (!isCurrent() || useJamStore.getState().isHost) return;
      if (res.status === 404) {
        useJamStore.getState().leaveJam();
        showToast.info(translate("jam.expired"));
        return;
      }
      if (res.ok) {
        const data = (await res.json()) as { ok: boolean; room: JamRoomState };
        if (!isCurrent() || useJamStore.getState().isHost) return;
        if (data.room) {
          useJamStore.setState({
            allowGuestControl: data.room.allowGuestControl ?? true,
            queue: (data.room.queue || []).map(toJamClientTrack),
            participants: data.room.participants,
          });

          if (data.room.currentTrack) {
            const currentTrack = usePlayerStore.getState().currentTrack;
            const currentPos = usePlayerStore.getState().positionMs;
            const status = usePlayerStore.getState().status;

            const clientTrack = toJamClientTrack(data.room.currentTrack);
            const now = Date.now() + getServerTimeOffset();
            const elapsed =
              data.room.status === "playing"
                ? Math.max(0, now - data.room.updatedAt)
                : 0;
            const expectedPos = data.room.positionMs + elapsed;

            // Se a música for diferente ou houver drift maior que 3.5 segundos
            if (currentTrack?.id !== clientTrack.id) {
              syncRemoteTrack(
                clientTrack,
                data.room.status,
                data.room.positionMs,
                data.room.updatedAt,
              );
            } else if (
              Math.abs(currentPos - expectedPos) > 3500 &&
              status === "playing"
            ) {
              setRemoteSyncingState(true, 1500);
              playerRuntime?.seek(expectedPos);
            } else if (status !== data.room.status) {
              if (data.room.status === "playing" && status !== "loading") {
                setRemoteSyncingState(true, 1500);
                playerRuntime?.seek(expectedPos);
                playerRuntime?.resume();
              } else if (data.room.status === "paused") {
                setRemoteSyncingState(true, 1500);
                playerRuntime?.pause();
              }
            }
          }
        }
      }
    } catch {
      // ignore background poll error
    }
  }, 4000);
}

async function sendJamSync(
  code: string,
  token: string,
  payload: {
    action:
      "PLAY" | "PAUSE" | "SEEK" | "TRACK_CHANGE" | "SKIP_NEXT" | "SKIP_PREV";
    track?: Track;
    positionMs?: number;
  },
) {
  try {
    await jamFetch(`${getApiBaseUrl()}/v1/jam/${code}/sync`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // network retry is handled by periodic status updates
  }
}

let syncCooldownTimer: ReturnType<typeof setTimeout> | null = null;

function setRemoteSyncingState(active: boolean, cooldownMs: number = 1800) {
  isRemoteSyncing = active;
  if (syncCooldownTimer) {
    clearTimeout(syncCooldownTimer);
    syncCooldownTimer = null;
  }
  if (active) {
    syncCooldownTimer = setTimeout(() => {
      isRemoteSyncing = false;
    }, cooldownMs);
  }
}

function syncRemoteTrack(
  track: Track,
  status: "playing" | "paused" | "idle",
  positionMs: number,
  updatedAt: number,
) {
  if (!track || !track.id) return;
  setRemoteSyncingState(true, 3000);

  const now = Date.now() + getServerTimeOffset();
  const elapsed = status === "playing" ? Math.max(0, now - updatedAt) : 0;
  const targetPos = Math.max(0, positionMs + elapsed);

  const currentTrack = usePlayerStore.getState().currentTrack;
  const currentStatus = usePlayerStore.getState().status;
  const currentPos = usePlayerStore.getState().positionMs;

  // Se já estamos tocando essa mesma faixa, sincroniza tempo / reprodução
  if (currentTrack?.id === track.id) {
    if (Math.abs(currentPos - targetPos) > 2000) {
      playerRuntime?.seek(targetPos);
    }
    if (
      status === "playing" &&
      currentStatus !== "playing" &&
      currentStatus !== "loading"
    ) {
      playerRuntime?.resume();
    } else if (status === "paused" && currentStatus === "playing") {
      playerRuntime?.pause();
    }
    return;
  }

  const syncCode = useJamStore.getState().code;
  const syncVersion = roomVersion;
  const syncTrackId = track.id;

  void playerEngine
    .playTrack(track, [track], "jam", null, undefined, undefined, targetPos)
    .then(() => {
      if (
        !syncCode ||
        !isCurrentRoom(syncCode, syncVersion) ||
        usePlayerStore.getState().currentTrack?.id !== syncTrackId
      ) {
        return;
      }
      if (status === "paused") {
        playerRuntime?.pause();
      }
    });
}

function handleRemoteSync(event: JamSyncEvent) {
  const myUserId = getAuthSession()?.user.id;
  if (event.senderId && myUserId && event.senderId === myUserId) {
    return;
  }

  // Comandos de controle de faixa vindos de convidados autorizados: o Host executa na fila
  if (event.action === "SKIP_NEXT") {
    if (useJamStore.getState().isHost) {
      void playerEngine.skipNext(false);
    }
    return;
  }
  if (event.action === "SKIP_PREV") {
    if (useJamStore.getState().isHost) {
      void playerEngine.skipPrevious();
    }
    return;
  }

  setRemoteSyncingState(true, 1800);
  lastSyncTimestamp = Date.now();

  const currentTrack = usePlayerStore.getState().currentTrack;
  const currentPos = usePlayerStore.getState().positionMs;

  if (event.action === "TRACK_CHANGE" && event.track) {
    syncRemoteTrack(
      toJamClientTrack(event.track),
      event.status,
      event.positionMs,
      event.updatedAt,
    );
    return;
  }

  if (event.track && (!currentTrack || currentTrack.id !== event.track.id)) {
    syncRemoteTrack(
      toJamClientTrack(event.track),
      event.status,
      event.positionMs,
      event.updatedAt,
    );
    return;
  }

  const now = Date.now() + getServerTimeOffset();
  const elapsed =
    event.status === "playing" ? Math.max(0, now - event.updatedAt) : 0;
  const targetPos = Math.max(0, event.positionMs + elapsed);

  if (event.action === "PLAY") {
    const playerState = usePlayerStore.getState();
    if (playerState.status === "loading") {
      return;
    }
    if (Math.abs(currentPos - targetPos) > 2000) {
      playerState.setPosition(targetPos);
      playerRuntime?.seek(targetPos);
    }
    playerRuntime?.resume();
  } else if (event.action === "PAUSE") {
    playerRuntime?.pause();
    if (event.positionMs !== undefined) {
      usePlayerStore.getState().setPosition(event.positionMs);
      playerRuntime?.seek(event.positionMs);
    }
  } else if (event.action === "SEEK") {
    usePlayerStore.getState().setPosition(event.positionMs);
    playerRuntime?.seek(event.positionMs);
  }
}

// Observador do player local: se este usuário puder sincronizar com a Jam, propaga as alterações
if (typeof usePlayerStore?.subscribe === "function") {
  usePlayerStore.subscribe((state, prev) => {
    const { code, isHost, allowGuestControl } = useJamStore.getState();
    if (!code || isRemoteSyncing) return;

    // Se for ouvinte e convidados não tiverem permissão de controle, não envia
    if (!isHost && !allowGuestControl) return;

    const version = roomVersion;

    // Faixa mudou
    if (state.currentTrack && state.currentTrack.id !== prev.currentTrack?.id) {
      void getValidAccessToken().then((token) => {
        if (token && isCurrentRoom(code, version)) {
          void sendJamSync(code, token, {
            action: "TRACK_CHANGE",
            track: state.currentTrack!,
            positionMs: state.positionMs,
          });
        }
      });
      return;
    }

    // Play / Pause mudou
    if (
      state.status !== prev.status &&
      (state.status === "playing" || state.status === "paused")
    ) {
      const action = state.status === "playing" ? "PLAY" : "PAUSE";
      void getValidAccessToken().then((token) => {
        if (token && isCurrentRoom(code, version)) {
          void sendJamSync(code, token, {
            action,
            track: state.currentTrack ?? undefined,
            positionMs: state.positionMs,
          });
        }
      });
      return;
    }

    // Seek disparado (salto manual para trás ou mais de 3 segundos para frente)
    const isBackwardSeek = state.positionMs < prev.positionMs - 500;
    const isForwardJump = state.positionMs > prev.positionMs + 3000;
    if (
      (isBackwardSeek || isForwardJump) &&
      Math.abs(Date.now() - lastSyncTimestamp) > 800
    ) {
      lastSyncTimestamp = Date.now();
      void getValidAccessToken().then((token) => {
        if (token && isCurrentRoom(code, version)) {
          void sendJamSync(code, token, {
            action: "SEEK",
            track: state.currentTrack ?? undefined,
            positionMs: state.positionMs,
          });
        }
      });
    }
  });
}

// Re-sincroniza o estado da Jam imediatamente ao retomar o foco da janela
if (typeof window !== "undefined") {
  window.addEventListener("focus", () => {
    const { code, isHost } = useJamStore.getState();
    if (!code || isHost) return;

    const version = roomVersion;
    const isCurrentGuest = () =>
      isCurrentRoom(code, version) && !useJamStore.getState().isHost;
    void getValidAccessToken()
      .then((accessToken) => {
        if (!isCurrentGuest()) return null;
        return jamFetch(`${getApiBaseUrl()}/v1/jam/${code}`, {
          headers: accessToken
            ? { Authorization: `Bearer ${accessToken}` }
            : undefined,
        });
      })
      .then((res) => {
        if (!res || !isCurrentGuest()) return null;
        if (res.status === 404) {
          useJamStore.getState().leaveJam();
          return null;
        }
        return res.ok ? res.json() : null;
      })
      .then((data: { room?: JamRoomState } | null) => {
        if (!isCurrentGuest() || !data?.room) return;
        useJamStore.setState({
          allowGuestControl: data.room.allowGuestControl ?? true,
          queue: (data.room.queue || []).map(toJamClientTrack),
          participants: data.room.participants,
        });

        if (data.room.currentTrack) {
          const currentTrack = usePlayerStore.getState().currentTrack;
          const currentPos = usePlayerStore.getState().positionMs;
          const status = usePlayerStore.getState().status;

          const clientTrack = toJamClientTrack(data.room.currentTrack);
          const now = Date.now() + getServerTimeOffset();
          const elapsed =
            data.room.status === "playing"
              ? Math.max(0, now - data.room.updatedAt)
              : 0;
          const expectedPos = data.room.positionMs + elapsed;

          if (currentTrack?.id !== clientTrack.id) {
            syncRemoteTrack(
              clientTrack,
              data.room.status,
              data.room.positionMs,
              data.room.updatedAt,
            );
          } else if (
            Math.abs(currentPos - expectedPos) > 2500 &&
            status === "playing"
          ) {
            setRemoteSyncingState(true, 1500);
            playerRuntime?.seek(expectedPos);
          } else if (status !== data.room.status) {
            if (data.room.status === "playing" && status !== "loading") {
              setRemoteSyncingState(true, 1500);
              playerRuntime?.seek(expectedPos);
              playerRuntime?.resume();
            } else if (data.room.status === "paused") {
              setRemoteSyncingState(true, 1500);
              playerRuntime?.pause();
            }
          }
        }
      })
      .catch(() => {});
  });
}
