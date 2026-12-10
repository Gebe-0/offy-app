import { app, type IpcMainInvokeEvent } from "electron";
import { autoUpdater } from "electron-updater";
import { handleTrusted } from "./ipc-guard.js";
import { verifyReleaseInstaller } from "./release-verify.js";

export function isNewerSemver(remote: string, current: string): boolean {
  const r = remote
    .replace(/^v/, "")
    .trim()
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const c = current
    .replace(/^v/, "")
    .trim()
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(r.length, c.length); i++) {
    const rv = r[i] ?? 0;
    const cv = c[i] ?? 0;
    if (rv > cv) return true;
    if (rv < cv) return false;
  }
  return false;
}

export function registerUpdaterIpc(
  sendToMain: (channel: string, ...args: unknown[]) => void,
  isMainWindowFrame: (event: IpcMainInvokeEvent) => boolean,
): { startBackgroundCheck: () => void; stop: () => void } {
  let initialUpdateCheckTimer: ReturnType<typeof setTimeout> | null = null;
  let downloadedUpdateInfo: { version: string; filePath: string } | null = null;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  try {
    autoUpdater.setFeedURL({
      provider: "generic",
      url: "https://api.cloudfy.shop/releases",
    });
  } catch {
    // Ignored if custom feed URL fails in unpackaged mode
  }

  autoUpdater.on("update-available", (info) => {
    sendToMain("updater:update-available", {
      version: info.version,
      releaseDate: info.releaseDate,
      releaseNotes:
        typeof info.releaseNotes === "string" ? info.releaseNotes : undefined,
    });
  });

  autoUpdater.on("download-progress", (progressObj) => {
    sendToMain("updater:download-progress", {
      percent: Math.round(progressObj.percent * 10) / 10,
      transferred: progressObj.transferred,
      total: progressObj.total,
      bytesPerSecond: progressObj.bytesPerSecond,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    if (info?.version && (info as any)?.downloadedFile) {
      downloadedUpdateInfo = {
        version: info.version,
        filePath: String((info as any).downloadedFile),
      };
    }
    sendToMain("updater:update-downloaded", {
      version: info.version,
    });
  });

  autoUpdater.on("error", (err) => {
    console.error(
      "\x1b[31m updater \x1b[0m autoUpdater error:",
      err?.message || err,
    );
    const msg = err?.message || "";
    if (
      msg.includes("app-update.yml") ||
      msg.includes("latest.yml") ||
      msg.includes("404") ||
      msg.includes("HttpError") ||
      (err as any)?.code === "ENOENT" ||
      msg.includes("ENOENT")
    ) {
      return;
    }

    sendToMain("updater:error", {
      message: msg || "Update check failed",
    });
  });

  handleTrusted(
    "updater:check-for-updates",
    async () => {
      if (app.isPackaged) {
        try {
          const result = await autoUpdater.checkForUpdates();
          if (result?.updateInfo?.version) {
            return {
              available: isNewerSemver(
                result.updateInfo.version,
                app.getVersion(),
              ),
              version: result.updateInfo.version,
              releaseNotes:
                typeof result.updateInfo.releaseNotes === "string"
                  ? result.updateInfo.releaseNotes
                  : undefined,
            };
          }
        } catch (err: any) {
          console.warn(
            "\x1b[33m updater \x1b[0m autoUpdater check failed, fallback to GitHub API:",
            err?.message || err,
          );
        }
      }

      try {
        const res = await fetch(
          "https://api.github.com/repos/Gebe-0/offy-app/releases/latest",
          {
            headers: {
              "User-Agent": "OFFY-Desktop-Client",
              Accept: "application/vnd.github.v3+json",
            },
            signal: AbortSignal.timeout(10_000),
          },
        );

        if (res.status === 404) return { available: false };
        if (!res.ok) {
          return { available: false, error: `GitHub API error: ${res.status}` };
        }

        const data = (await res.json()) as {
          tag_name?: string;
          body?: string;
        };
        const cleanLatest = (data?.tag_name || "").replace(/^v/, "").trim();
        if (!cleanLatest) return { available: false };

        return {
          available: isNewerSemver(cleanLatest, app.getVersion()),
          version: cleanLatest,
          releaseNotes: data?.body || undefined,
        };
      } catch (err: any) {
        return {
          available: false,
          error: err?.message || "Failed to check for updates",
        };
      }
    },
    isMainWindowFrame,
  );

  handleTrusted(
    "updater:download-update",
    async () => {
      if (!app.isPackaged) {
        return { success: false, error: "Updater is disabled in dev mode" };
      }
      try {
        await autoUpdater.checkForUpdates();
        await autoUpdater.downloadUpdate();
        return { success: true };
      } catch (err: any) {
        console.error(
          "\x1b[31m updater \x1b[0m Verified update download failed:",
          err?.message || err,
        );
        return {
          success: false,
          error: err?.message || "Verified update download failed",
        };
      }
    },
    isMainWindowFrame,
  );

  handleTrusted(
    "updater:quit-and-install",
    async () => {
      if (!downloadedUpdateInfo?.filePath) {
        const msg =
          "Instalador da atualização não encontrado para verificação.";
        console.error("\x1b[31m updater \x1b[0m", msg);
        sendToMain("updater:error", { message: msg });
        return false;
      }
      try {
        const verification = await verifyReleaseInstaller(
          downloadedUpdateInfo.version,
          downloadedUpdateInfo.filePath,
        );
        if (!verification.ok) {
          console.error(
            "\x1b[31m updater \x1b[0m Ed25519 verification failed:",
            verification.error,
          );
          sendToMain("updater:error", { message: verification.error });
          return false;
        }
      } catch (err: any) {
        const msg =
          err?.message || "Falha ao verificar assinatura da atualização.";
        console.error(
          "\x1b[31m updater \x1b[0m Ed25519 verification threw:",
          msg,
        );
        sendToMain("updater:error", { message: msg });
        return false;
      }
      setImmediate(() => {
        autoUpdater.quitAndInstall(false, true);
      });
      return true;
    },
    isMainWindowFrame,
  );

  return {
    startBackgroundCheck() {
      if (!app.isPackaged) return;
      initialUpdateCheckTimer = setTimeout(() => {
        initialUpdateCheckTimer = null;
        autoUpdater.checkForUpdates().catch((err) => {
          console.error(
            "\x1b[31m updater \x1b[0m background check error:",
            err?.message || err,
          );
        });
      }, 4000);
    },
    stop() {
      if (initialUpdateCheckTimer) {
        clearTimeout(initialUpdateCheckTimer);
        initialUpdateCheckTimer = null;
      }
    },
  };
}
