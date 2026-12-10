import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, getApiBaseUrl, getAuthSession } from "@/shared/api";
import type { DiscordConnection } from "@/shared/contracts";
import { useAuthStore } from "@/features/auth";
import { useDiscordLinkStore } from "../store/discordLinkStore";

const POLL_MS = 2_000;
const WAIT_LIMIT_MS = 10 * 60_000;

export type DiscordConnectionError = "not_configured" | "timeout" | "failed";

async function pollConnectAttempt(
  attemptId: string,
): Promise<{ status: string; reason: string | null } | null> {
  try {
    const token = getAuthSession()?.accessToken;
    if (!token) return null;
    const res = await fetch(
      `${getApiBaseUrl()}/v1/me/connections/attempts/${encodeURIComponent(attemptId)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
    );
    if (!res.ok) return null;
    return (await res.json()) as { status: string; reason: string | null };
  } catch {
    return null;
  }
}

export interface DiscordConnectionState {
  signedIn: boolean;
  loading: boolean;
  connection: DiscordConnection | null;
  waiting: boolean;
  busy: boolean;
  error: DiscordConnectionError | null;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  cancel: () => void;
}

function useSignedInUserId(): string | null {
  return useAuthStore((state) =>
    state.status === "authenticated" ? (state.user?.id ?? null) : null,
  );
}

export function useDiscordConnection(): DiscordConnectionState {
  const userId = useSignedInUserId();
  const mine = useDiscordLinkStore((state) => state.userId === userId);
  const connection = useDiscordLinkStore((state) =>
    state.userId === userId ? state.connection : null,
  );
  const checked = useDiscordLinkStore((state) =>
    state.userId === userId ? state.checked : false,
  );
  const setConnection = useDiscordLinkStore((state) => state.setConnection);
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DiscordConnectionError | null>(null);
  const waitStarted = useRef(0);
  const attemptIdRef = useRef<string | null>(null);
  const attemptGenRef = useRef(0);
  const inFlightRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!userId) return null;
    const profile = await api.getMyProfile();
    setConnection(userId, profile.identity.discord);
    return profile.identity.discord;
  }, [userId, setConnection]);

  useEffect(() => {
    if (!userId) return;
    void refresh().catch(() => undefined);
  }, [userId, refresh]);

  useEffect(() => {
    if (!waiting) return;
    const gen = attemptGenRef.current;
    const check = () => {
      if (inFlightRef.current || gen !== attemptGenRef.current) return;
      if (Date.now() - waitStarted.current > WAIT_LIMIT_MS) {
        attemptIdRef.current = null;
        setWaiting(false);
        setError("timeout");
        return;
      }
      inFlightRef.current = true;
      void (async () => {
        try {
          const activeAttemptId = attemptIdRef.current;
          if (activeAttemptId) {
            const attemptStatus = await pollConnectAttempt(activeAttemptId);
            if (gen !== attemptGenRef.current) return;
            if (attemptStatus?.status === "failed") {
              attemptIdRef.current = null;
              setWaiting(false);
              setError(
                attemptStatus.reason === "expired" ? "timeout" : "failed",
              );
              return;
            }
          }
          const found = await refresh();
          if (gen !== attemptGenRef.current) return;
          if (found) {
            attemptIdRef.current = null;
            setWaiting(false);
          }
        } catch {
          // ignore transient poll errors
        } finally {
          inFlightRef.current = false;
        }
      })();
    };
    const timer = window.setInterval(check, POLL_MS);
    window.addEventListener("focus", check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [waiting, refresh]);

  const connect = useCallback(async () => {
    setBusy(true);
    setError(null);
    attemptGenRef.current += 1;
    try {
      const res = (await api.connectAccount("discord")) as {
        authorizeUrl: string;
        attemptId?: string;
      };
      attemptIdRef.current = res.attemptId ?? null;
      waitStarted.current = Date.now();
      window.open(res.authorizeUrl, "_blank", "noopener,noreferrer");
      setWaiting(true);
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "PROVIDER_NOT_CONFIGURED"
          ? "not_configured"
          : "failed",
      );
    } finally {
      setBusy(false);
    }
  }, []);

  const disconnect = useCallback(async () => {
    if (!userId) return;
    setBusy(true);
    setError(null);
    attemptGenRef.current += 1;
    attemptIdRef.current = null;
    try {
      await api.disconnectAccount("discord");
      setConnection(userId, null);
      setWaiting(false);
    } catch {
      setError("failed");
    } finally {
      setBusy(false);
    }
  }, [userId, setConnection]);

  const cancel = useCallback(() => {
    attemptGenRef.current += 1;
    attemptIdRef.current = null;
    setWaiting(false);
    setError(null);
  }, []);

  return {
    signedIn: userId !== null,
    loading: userId !== null && !(mine && checked),
    connection,
    waiting,
    busy,
    error,
    connect,
    disconnect,
    cancel,
  };
}
