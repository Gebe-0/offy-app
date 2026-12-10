import fs from "node:fs";
import path from "node:path";
import { app, session, shell, type IpcMainInvokeEvent } from "electron";
import { handleTrusted } from "./ipc-guard.js";

async function getDirectorySizeSafe(dirPath: string): Promise<number> {
  let total = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await getDirectorySizeSafe(full);
      } else if (entry.isFile()) {
        const s = await fs.promises.stat(full);
        total += s.size;
      }
    }
  } catch {}
  return total;
}

function getCacheDirectory(): string {
  const userData = app.getPath("userData");
  const subCache = path.join(userData, "Cache");
  return fs.existsSync(subCache) ? subCache : userData;
}

export function registerStorageIpc(
  isMainWindowFrame: (event: IpcMainInvokeEvent) => boolean,
  getLastSavedExportPath: () => string | null,
): void {
  const openFolderOrItem = async () => {
    try {
      const downloadsPath = path.resolve(app.getPath("downloads"));
      const lastSavedExportPath = getLastSavedExportPath();
      if (lastSavedExportPath && fs.existsSync(lastSavedExportPath)) {
        const resolved = path.resolve(lastSavedExportPath);
        const stat = fs.statSync(resolved);
        if (stat.isFile()) {
          shell.showItemInFolder(resolved);
          return true;
        }
        if (stat.isDirectory()) {
          await shell.openPath(resolved);
          return true;
        }
      }
      await shell.openPath(downloadsPath);
      return true;
    } catch (err) {
      console.error("\x1b[41;37m shell \x1b[0m open-export-folder error:", err);
      return false;
    }
  };

  handleTrusted(
    "shell:open-downloads",
    () => openFolderOrItem(),
    isMainWindowFrame,
  );
  handleTrusted(
    "shell:open-export-folder",
    () => openFolderOrItem(),
    isMainWindowFrame,
  );

  handleTrusted(
    "storage:get-cache-stats",
    async () => {
      try {
        const userData = app.getPath("userData");
        const cachePath = getCacheDirectory();

        const [
          sessionCache,
          diskHttpCache,
          diskCodeCache,
          swCache,
          idbCache,
          lsCache,
          blobCache,
        ] = await Promise.all([
          session.defaultSession.getCacheSize().catch(() => 0),
          getDirectorySizeSafe(path.join(userData, "Cache")),
          getDirectorySizeSafe(path.join(userData, "Code Cache")),
          getDirectorySizeSafe(path.join(userData, "Service Worker")),
          getDirectorySizeSafe(path.join(userData, "IndexedDB")),
          getDirectorySizeSafe(path.join(userData, "Local Storage")),
          getDirectorySizeSafe(path.join(userData, "blob_storage")),
        ]);

        const httpCacheSize = Math.max(sessionCache, diskHttpCache);

        return {
          cacheSize: httpCacheSize + diskCodeCache,
          httpCacheSize,
          codeCacheSize: diskCodeCache,
          serviceWorkerSize: swCache,
          indexedDbSize: idbCache,
          localStorageSize: lsCache,
          blobStorageSize: blobCache,
          cachePath,
        };
      } catch (err) {
        console.error(
          "\x1b[41;37m storage \x1b[0m get-cache-stats error:",
          err,
        );
        return {
          cacheSize: 0,
          httpCacheSize: 0,
          codeCacheSize: 0,
          serviceWorkerSize: 0,
          indexedDbSize: 0,
          localStorageSize: 0,
          blobStorageSize: 0,
          cachePath: app.getPath("userData"),
        };
      }
    },
    isMainWindowFrame,
  );

  handleTrusted(
    "shell:open-cache-folder",
    async () => {
      try {
        await shell.openPath(getCacheDirectory());
        return true;
      } catch (err) {
        console.error(
          "\x1b[41;37m shell \x1b[0m open-cache-folder error:",
          err,
        );
        return false;
      }
    },
    isMainWindowFrame,
  );

  handleTrusted(
    "storage:clear-covers-cache",
    async () => {
      try {
        // Use Electron's session API instead of unlinking live Chromium Service Worker dirs
        await session.defaultSession.clearStorageData({
          storages: ["serviceworkers", "cachestorage"],
        });
        return true;
      } catch (err) {
        console.error(
          "\x1b[41;37m storage \x1b[0m clear-covers-cache error:",
          err,
        );
        return false;
      }
    },
    isMainWindowFrame,
  );

  handleTrusted(
    "storage:clear-audio-cache",
    async (_event, clearEntireDb?: boolean) => {
      try {
        if (clearEntireDb) {
          await session.defaultSession
            .clearStorageData({ storages: ["indexdb"] })
            .catch(() => {});
        }
        await session.defaultSession.clearCache().catch(() => {});
        return true;
      } catch (err) {
        console.error(
          "\x1b[41;37m storage \x1b[0m clear-audio-cache error:",
          err,
        );
        return false;
      }
    },
    isMainWindowFrame,
  );

  // Clears Chromium HTTP cache via Electron's session API without touching live dirs or V8 Code Cache
  handleTrusted(
    "storage:clear-http-cache",
    async () => {
      try {
        await session.defaultSession.clearCache();
        return true;
      } catch (err) {
        console.error(
          "\x1b[41;37m storage \x1b[0m clear-http-cache error:",
          err,
        );
        return false;
      }
    },
    isMainWindowFrame,
  );
}
