import {
  app,
  BrowserWindow,
  net,
  safeStorage,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import path from "node:path";
import {
  AuthSessionStore,
  type AuthSessionStoreDeps,
  type SessionCipher,
  type StoredAuthSession,
} from "./auth-session-store.js";
import { signRequest, syncServerTime } from "./crypto.js";
import { handleTrusted, isAppUrl, onTrusted } from "./ipc-guard.js";

function signedRequestHeaders(
  method: string,
  path: string,
  body: string,
): Record<string, string> {
  try {
    const signed = signRequest({ method, path, body });
    return {
      "x-offy-signature": signed.signature,
      "x-offy-timestamp": String(signed.timestamp),
      "x-offy-nonce": signed.nonce,
    };
  } catch (err) {
    console.error(
      "\x1b[41;37m signer \x1b[0m auth refresh signing failed:",
      err,
    );
    return {};
  }
}

export function isRealKeyringAvailable(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (
    process.platform === "linux" &&
    typeof safeStorage.getSelectedStorageBackend === "function"
  ) {
    return safeStorage.getSelectedStorageBackend() !== "basic_text";
  }
  return true;
}

// Keep raw refreshToken strictly inside the main process when broadcasting or returning to renderer.
function toRendererSession(
  session: StoredAuthSession | null,
): StoredAuthSession | null {
  if (!session) return null;
  return {
    ...session,
    refreshToken: "",
  };
}

export function registerAuthSessionIpc(
  isAllowed: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean = () => true,
): AuthSessionStore {
  const cipher: SessionCipher = {
    available: isRealKeyringAvailable,
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (data) => safeStorage.decryptString(data),
  };
  const deps: AuthSessionStoreDeps = {
    fetch: (url, init) => net.fetch(url, init),
    syncClock: (dateHeader) => {
      syncServerTime(dateHeader);
    },
    signHeaders: signedRequestHeaders,
  };
  const store = new AuthSessionStore(
    path.join(app.getPath("userData"), "auth", "session.json"),
    cipher,
    deps,
  );
  // youtube account tokens reuse the encrypted file only; their refresh stays in the renderer
  const youtubeStore = new AuthSessionStore(
    path.join(app.getPath("userData"), "auth", "youtube-session.json"),
    cipher,
    deps,
  );

  store.onChange((session, origin) => {
    const safeSession = toRendererSession(session);
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      const contents = win.webContents;
      if (contents.id === origin || !isAppUrl(contents.getURL())) continue;
      contents.send("auth:session-changed", safeSession);
    }
  });

  onTrusted(
    "auth:get-session",
    (event) => {
      event.returnValue = toRendererSession(store.get());
    },
    isAllowed,
  );

  handleTrusted(
    "auth:get-session-async",
    () => toRendererSession(store.get()),
    isAllowed,
  );

  handleTrusted(
    "auth:is-ephemeral",
    () => !isRealKeyringAvailable(),
    isAllowed,
  );

  handleTrusted(
    "auth:set-session",
    (event, next: unknown) =>
      toRendererSession(store.set(next, event.sender.id)),
    isAllowed,
  );

  handleTrusted(
    "auth:refresh",
    async (
      event,
      input: { apiBaseUrl?: unknown; refreshToken?: unknown } | undefined,
    ) => {
      const apiBaseUrl =
        typeof input?.apiBaseUrl === "string" ? input.apiBaseUrl : "";
      const refreshToken =
        typeof input?.refreshToken === "string" && input.refreshToken.length > 0
          ? input.refreshToken
          : undefined;
      const result = await store.refresh(
        apiBaseUrl,
        refreshToken,
        event.sender.id,
      );
      return {
        ...result,
        session: toRendererSession(result.session),
      };
    },
    isAllowed,
  );

  handleTrusted(
    "auth:logout",
    async (event, apiBaseUrl: unknown) => {
      const base = typeof apiBaseUrl === "string" ? apiBaseUrl : "";
      await store.logout(base, event.sender.id);
    },
    isAllowed,
  );

  onTrusted(
    "youtube-auth:get-session",
    (event) => {
      event.returnValue = youtubeStore.get();
    },
    isAllowed,
  );

  handleTrusted(
    "youtube-auth:get-session-async",
    () => youtubeStore.get(),
    isAllowed,
  );

  handleTrusted(
    "youtube-auth:set-session",
    (_event, next: unknown) => youtubeStore.set(next),
    isAllowed,
  );

  return store;
}
