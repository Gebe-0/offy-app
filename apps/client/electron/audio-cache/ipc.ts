import type { IpcMainInvokeEvent } from "electron";
import { handleTrusted } from "../ipc-guard";
import type { DiskAudioCache } from "./store";

export function setupAudioCacheIpc(
  cache: DiskAudioCache,
  isAllowed: (event: IpcMainInvokeEvent) => boolean,
): void {
  const guard = (event: IpcMainInvokeEvent): boolean => isAllowed(event);

  handleTrusted("audio-cache:list-ids", (event) => {
    if (!guard(event)) return [];
    return cache.listIds();
  });

  handleTrusted("audio-cache:has", (event, trackId: string) => {
    if (!guard(event) || typeof trackId !== "string") return false;
    return cache.has(trackId);
  });

  handleTrusted(
    "audio-cache:put",
    (
      event,
      input: {
        trackId: string;
        data: Uint8Array | ArrayBuffer;
        mimeType?: string;
      },
    ) => {
      if (!guard(event) || !input || typeof input.trackId !== "string") {
        return false;
      }
      const bytes =
        input.data instanceof Uint8Array
          ? input.data
          : input.data instanceof ArrayBuffer
            ? new Uint8Array(input.data)
            : null;
      if (!bytes) return false;
      return cache.put(input.trackId, bytes, input.mimeType || "audio/ogg");
    },
  );

  handleTrusted("audio-cache:touch", (event, trackId: string) => {
    if (!guard(event) || typeof trackId !== "string") return;
    return cache.touch(trackId);
  });

  handleTrusted("audio-cache:remove", (event, trackId: string) => {
    if (!guard(event) || typeof trackId !== "string") return false;
    return cache.remove(trackId);
  });

  handleTrusted("audio-cache:clear", (event) => {
    if (!guard(event)) return false;
    return cache.clear().then(() => true);
  });

  handleTrusted("audio-cache:total-bytes", (event) => {
    if (!guard(event)) return 0;
    return cache.getTotalBytes();
  });

  handleTrusted("audio-cache:enforce-limit", (event, limitBytes: number) => {
    if (!guard(event) || typeof limitBytes !== "number") return 0;
    return cache.enforceLimit(limitBytes);
  });
}
