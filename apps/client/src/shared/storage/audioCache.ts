import { offyDb } from "./offyDb";

export const AUDIO_CACHE_LIMIT_STORAGE_KEY = "offy_audio_cache_limit_bytes";

export const DEFAULT_AUDIO_CACHE_LIMIT_BYTES = 3 * 1024 * 1024 * 1024;

export const MIN_AUDIO_CACHE_LIMIT_BYTES = 250 * 1024 * 1024;

function getDiskBridge() {
  if (typeof window === "undefined") return null;

  const api = window.offyElectron;

  return api?.audioCachePut ? api : null;
}

function cachedAudioUrl(trackId: string): string {
  return `offy-local://cached-audio/${encodeURIComponent(trackId)}`;
}

class AudioCache {
  private activeUrls = new Map<string, string>();

  private generation = 0;

  private cachedIds = new Set<string>();

  private cachedIdsState: "idle" | "loading" | "ready" = "idle";

  private cachedIdsEpoch = 0;

  private cachedIdsListeners = new Set<() => void>();

  // bumped by a clear: downloads started before it must not write back

  currentGeneration(): number {
    return this.generation;
  }

  invalidate(): void {
    this.generation += 1;

    this.revokeAll();

    this.cachedIdsEpoch += 1;

    this.cachedIds.clear();

    this.cachedIdsState = "ready";

    this.notifyCachedIds();
  }

  isCached(trackId: string): boolean {
    return this.cachedIds.has(trackId);
  }

  subscribeCachedIds(listener: () => void): () => void {
    this.cachedIdsListeners.add(listener);

    if (this.cachedIdsState === "idle") void this.loadCachedIds();

    return () => {
      this.cachedIdsListeners.delete(listener);
    };
  }

  private async loadCachedIds(): Promise<void> {
    this.cachedIdsState = "loading";

    const epoch = this.cachedIdsEpoch;

    const disk = getDiskBridge();

    const [diskIds, idbIds] = await Promise.all([
      disk?.audioCacheListIds
        ? disk.audioCacheListIds().catch(() => [] as string[])
        : Promise.resolve([] as string[]),

      offyDb.listAudioIds().catch(() => [] as string[]),
    ]);

    if (this.cachedIdsState !== "loading") return;

    if (epoch !== this.cachedIdsEpoch) {
      void this.loadCachedIds();

      return;
    }

    this.cachedIds = new Set([...diskIds, ...idbIds]);

    this.cachedIdsState = "ready";

    this.notifyCachedIds();
  }

  private markCached(trackId: string, cached: boolean): void {
    this.cachedIdsEpoch += 1;

    if (cached === this.cachedIds.has(trackId)) return;

    if (cached) this.cachedIds.add(trackId);
    else this.cachedIds.delete(trackId);

    this.notifyCachedIds();
  }

  private notifyCachedIds(): void {
    for (const listener of this.cachedIdsListeners) listener();
  }

  getLimitBytes(): number {
    if (typeof window === "undefined" || !window.localStorage) {
      return DEFAULT_AUDIO_CACHE_LIMIT_BYTES;
    }

    const val = localStorage.getItem(AUDIO_CACHE_LIMIT_STORAGE_KEY);

    if (!val) return DEFAULT_AUDIO_CACHE_LIMIT_BYTES;

    const num = parseInt(val, 10);

    if (isNaN(num)) return DEFAULT_AUDIO_CACHE_LIMIT_BYTES;

    if (num === 0) return 0;

    return Math.max(MIN_AUDIO_CACHE_LIMIT_BYTES, num);
  }

  async setLimitBytes(bytes: number): Promise<void> {
    if (typeof window !== "undefined" && window.localStorage) {
      if (bytes === 0) {
        localStorage.setItem(AUDIO_CACHE_LIMIT_STORAGE_KEY, "0");
      } else {
        const clamped = Math.max(MIN_AUDIO_CACHE_LIMIT_BYTES, bytes);

        localStorage.setItem(AUDIO_CACHE_LIMIT_STORAGE_KEY, String(clamped));
      }
    }

    await this.enforceCacheLimit();
  }

  async enforceCacheLimit(customLimit?: number): Promise<number> {
    const limit =
      customLimit !== undefined ? customLimit : this.getLimitBytes();

    if (limit <= 0) return 0;

    let evictedBytes = 0;

    const disk = getDiskBridge();

    if (disk?.audioCacheEnforceLimit) {
      evictedBytes += await disk.audioCacheEnforceLimit(limit).catch(() => 0);

      if (evictedBytes > 0) {
        void this.loadCachedIds();
      }
    }

    const totalBytes = await offyDb.getTotalAudioBytes();

    if (totalBytes <= limit) return evictedBytes;

    const targetBytes = Math.floor(limit * 0.9);

    const bytesToEvict = totalBytes - targetBytes;

    let idbEvicted = 0;

    const oldest = await offyDb.getOldestAudioRecords();

    for (const item of oldest) {
      if (idbEvicted >= bytesToEvict) break;

      const size = item.byteSize || item.blob?.size || 0;

      await this.deleteAudio(item.trackId);

      idbEvicted += size;
    }

    return evictedBytes + idbEvicted;
  }

  async getAudioSrc(trackId: string): Promise<string | null> {
    const disk = getDiskBridge();

    if (disk?.audioCacheHas) {
      const onDisk = await disk.audioCacheHas(trackId).catch(() => false);

      if (onDisk) {
        void disk.audioCacheTouch?.(trackId);

        return cachedAudioUrl(trackId);
      }
    }

    if (this.activeUrls.has(trackId)) {
      void offyDb.touchAudio(trackId);

      return this.activeUrls.get(trackId)!;
    }

    const record = await offyDb.getAudio(trackId);

    if (!record) return null;

    void offyDb.touchAudio(trackId);

    if (typeof URL !== "undefined" && URL.createObjectURL) {
      const objectUrl = URL.createObjectURL(record.blob);

      this.activeUrls.set(trackId, objectUrl);

      return objectUrl;
    }

    return null;
  }

  async saveAudioBlob(
    trackId: string,

    blob: Blob,

    mimeType: string = "audio/ogg",

    generation?: number,
  ): Promise<boolean> {
    if (generation !== undefined && generation !== this.generation)
      return false;

    const disk = getDiskBridge();

    if (disk?.audioCachePut) {
      const bytes = new Uint8Array(await blob.arrayBuffer());

      if (generation !== undefined && generation !== this.generation)
        return false;

      const ok = await disk

        .audioCachePut({ trackId, data: bytes, mimeType })

        .catch(() => false);

      if (ok) {
        this.markCached(trackId, true);

        await this.enforceCacheLimit();

        return true;
      }
    }

    await offyDb.putAudio(trackId, blob, mimeType);

    this.markCached(trackId, true);

    await this.enforceCacheLimit();

    return true;
  }

  async saveAudioFromUrl(
    trackId: string,

    url: string,

    mimeType?: string,
  ): Promise<void> {
    try {
      const response = await fetch(url);

      if (!response.ok) return;

      const blob = await response.blob();

      const resolvedMime = mimeType || blob.type || "audio/ogg";

      await this.saveAudioBlob(trackId, blob, resolvedMime);
    } catch {}
  }

  async hasAudio(trackId: string): Promise<boolean> {
    const disk = getDiskBridge();

    if (disk?.audioCacheHas) {
      const onDisk = await disk.audioCacheHas(trackId).catch(() => false);

      if (onDisk) return true;
    }

    return offyDb.hasAudio(trackId);
  }

  async deleteAudio(trackId: string): Promise<void> {
    this.revokeTrackUrl(trackId);

    const disk = getDiskBridge();

    if (disk?.audioCacheRemove) {
      await disk.audioCacheRemove(trackId).catch(() => false);
    }

    await offyDb.deleteAudio(trackId);

    this.markCached(trackId, false);
  }

  revokeTrackUrl(trackId: string): void {
    const existing = this.activeUrls.get(trackId);

    if (existing && typeof URL !== "undefined" && URL.revokeObjectURL) {
      URL.revokeObjectURL(existing);

      this.activeUrls.delete(trackId);
    }
  }

  revokeAll(): void {
    if (typeof URL !== "undefined" && URL.revokeObjectURL) {
      for (const url of this.activeUrls.values()) {
        URL.revokeObjectURL(url);
      }
    }

    this.activeUrls.clear();
  }
}

export const audioCache = new AudioCache();
