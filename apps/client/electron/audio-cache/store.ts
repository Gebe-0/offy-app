import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export interface AudioCacheEntry {
  trackId: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  lastPlayedAt: number;
}

interface AudioCacheIndex {
  version: 1;
  entries: Record<string, AudioCacheEntry>;
}

const MIME_TO_EXT: Record<string, string> = {
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/mpeg": ".mp3",
  "audio/flac": ".flac",
  "audio/wav": ".wav",
};

const MAX_AUDIO_FILE_BYTES = 200 * 1024 * 1024; // 200 MB safety cap per cached track

function extForMime(mimeType: string): string {
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_TO_EXT[clean] ?? ".bin";
}

function hashTrackId(trackId: string): string {
  return crypto.createHash("sha1").update(trackId).digest("hex").slice(0, 20);
}

export interface DiskAudioCache {
  listIds(): Promise<string[]>;
  has(trackId: string): Promise<boolean>;
  put(trackId: string, data: Uint8Array, mimeType: string): Promise<boolean>;
  touch(trackId: string): Promise<void>;
  remove(trackId: string): Promise<boolean>;
  clear(): Promise<void>;
  getTotalBytes(): Promise<number>;
  enforceLimit(limitBytes: number): Promise<number>;
  locate(trackId: string): Promise<{ path: string; mimeType: string } | null>;
}

export function createDiskAudioCache(rootDir: string): DiskAudioCache {
  const indexPath = path.join(rootDir, "index.json");
  let loaded = false;
  let index: AudioCacheIndex = { version: 1, entries: {} };
  let writeChain = Promise.resolve();

  async function ensureLoaded(): Promise<void> {
    if (loaded) return;
    loaded = true;
    await fsp.mkdir(rootDir, { recursive: true });
    try {
      const raw = await fsp.readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AudioCacheIndex>;
      if (parsed && parsed.entries && typeof parsed.entries === "object") {
        index = { version: 1, entries: { ...parsed.entries } };
      }
    } catch {
      index = { version: 1, entries: {} };
    }
  }

  function schedulePersist(): Promise<void> {
    const snapshot = JSON.stringify(index);
    writeChain = writeChain
      .then(async () => {
        await fsp.mkdir(rootDir, { recursive: true });
        const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(tmp, snapshot, "utf8");
        await fsp.rename(tmp, indexPath);
      })
      .catch(() => {});
    return writeChain;
  }

  return {
    async listIds() {
      await ensureLoaded();
      return Object.keys(index.entries);
    },

    async has(trackId) {
      await ensureLoaded();
      const entry = index.entries[trackId];
      if (!entry) return false;
      const fullPath = path.join(rootDir, entry.fileName);
      if (!fs.existsSync(fullPath)) {
        delete index.entries[trackId];
        void schedulePersist();
        return false;
      }
      return true;
    },

    async put(trackId, data, mimeType) {
      if (
        !trackId ||
        data.byteLength === 0 ||
        data.byteLength > MAX_AUDIO_FILE_BYTES
      ) {
        return false;
      }
      await ensureLoaded();
      const prev = index.entries[trackId];
      const fileName = `${hashTrackId(trackId)}${extForMime(mimeType)}`;
      const fullPath = path.join(rootDir, fileName);
      const tmpPath = `${fullPath}.${Date.now()}.tmp`;
      await fsp.mkdir(rootDir, { recursive: true });
      await fsp.writeFile(tmpPath, data);
      await fsp.rename(tmpPath, fullPath);

      if (prev && prev.fileName !== fileName) {
        await fsp
          .rm(path.join(rootDir, prev.fileName), { force: true })
          .catch(() => {});
      }

      index.entries[trackId] = {
        trackId,
        fileName,
        mimeType: mimeType || "audio/ogg",
        byteSize: data.byteLength,
        lastPlayedAt: Date.now(),
      };
      await schedulePersist();
      return true;
    },

    async touch(trackId) {
      await ensureLoaded();
      const entry = index.entries[trackId];
      if (!entry) return;
      entry.lastPlayedAt = Date.now();
      await schedulePersist();
    },

    async remove(trackId) {
      await ensureLoaded();
      const entry = index.entries[trackId];
      if (!entry) return false;
      delete index.entries[trackId];
      await fsp
        .rm(path.join(rootDir, entry.fileName), { force: true })
        .catch(() => {});
      await schedulePersist();
      return true;
    },

    async clear() {
      await ensureLoaded();
      index = { version: 1, entries: {} };
      try {
        const items = await fsp.readdir(rootDir);
        await Promise.all(
          items.map((name) =>
            fsp
              .rm(path.join(rootDir, name), { recursive: true, force: true })
              .catch(() => {}),
          ),
        );
      } catch {}
      await schedulePersist();
    },

    async getTotalBytes() {
      await ensureLoaded();
      let total = 0;
      for (const entry of Object.values(index.entries)) {
        total += entry.byteSize || 0;
      }
      return total;
    },

    async enforceLimit(limitBytes) {
      if (limitBytes <= 0) return 0;
      await ensureLoaded();
      let total = 0;
      for (const entry of Object.values(index.entries)) {
        total += entry.byteSize || 0;
      }
      if (total <= limitBytes) return 0;

      const targetBytes = Math.floor(limitBytes * 0.9);
      const bytesToEvict = total - targetBytes;
      let evicted = 0;

      const oldest = Object.values(index.entries).sort(
        (a, b) => a.lastPlayedAt - b.lastPlayedAt,
      );
      for (const entry of oldest) {
        if (evicted >= bytesToEvict) break;
        delete index.entries[entry.trackId];
        await fsp
          .rm(path.join(rootDir, entry.fileName), { force: true })
          .catch(() => {});
        evicted += entry.byteSize || 0;
      }
      if (evicted > 0) await schedulePersist();
      return evicted;
    },

    async locate(trackId) {
      await ensureLoaded();
      const decodedId = (() => {
        try {
          return decodeURIComponent(trackId);
        } catch {
          return trackId;
        }
      })();
      const entry = index.entries[decodedId] ?? index.entries[trackId];
      if (!entry) return null;
      const resolvedRoot = path.resolve(rootDir);
      const fullPath = path.resolve(rootDir, entry.fileName);
      if (!fullPath.startsWith(resolvedRoot + path.sep)) return null;
      if (!fs.existsSync(fullPath)) return null;
      return { path: fullPath, mimeType: entry.mimeType };
    },
  };
}
