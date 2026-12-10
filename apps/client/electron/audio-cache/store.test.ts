import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDiskAudioCache } from "./store";

describe("DiskAudioCache", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "offy-audio-cache-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stores, locates, touches, and removes cached audio files on disk", async () => {
    const cache = createDiskAudioCache(tmpDir);
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    expect(await cache.put("track-1", payload, "audio/ogg")).toBe(true);
    expect(await cache.has("track-1")).toBe(true);
    expect(await cache.listIds()).toEqual(["track-1"]);
    expect(await cache.getTotalBytes()).toBe(5);

    const located = await cache.locate("track-1");
    expect(located).not.toBeNull();
    expect(located?.mimeType).toBe("audio/ogg");
    expect(fs.existsSync(located!.path)).toBe(true);

    await cache.touch("track-1");
    expect(await cache.remove("track-1")).toBe(true);
    expect(await cache.has("track-1")).toBe(false);
    expect(fs.existsSync(located!.path)).toBe(false);
  });

  it("evicts least recently played tracks when exceeding the byte limit", async () => {
    const cache = createDiskAudioCache(tmpDir);
    await cache.put("old-track", new Uint8Array(60), "audio/mpeg");
    await new Promise((r) => setTimeout(r, 15));
    await cache.put("new-track", new Uint8Array(60), "audio/mpeg");

    const evicted = await cache.enforceLimit(100);
    expect(evicted).toBe(60);
    expect(await cache.has("old-track")).toBe(false);
    expect(await cache.has("new-track")).toBe(true);
  });

  it("clears all cached files cleanly", async () => {
    const cache = createDiskAudioCache(tmpDir);
    await cache.put("a", new Uint8Array(10), "audio/webm");
    await cache.put("b", new Uint8Array(20), "audio/webm");
    await cache.clear();
    expect(await cache.listIds()).toEqual([]);
    expect(await cache.getTotalBytes()).toBe(0);
  });
});
