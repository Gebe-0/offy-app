import { initTelemetry } from "@/shared/telemetry";
import {
  forgetStorageAnalytics,
  registerStorageFeatureHooks,
} from "@/shared/utils/cacheManager";
import { api, initEdgeKey, registerSignOutTask } from "@/shared/api";
import { initClientVisitorSession } from "@/shared/youtube";
import { initSavedTracks, useSavedTracksStore } from "@/features/library/saved";
import { useLocalLibraryStore } from "@/features/library/local/store/localLibraryStore";
import { useCachedTracksStore } from "@/features/library/cached/store/cachedTracksStore";
import { lyricsCache } from "@/features/lyrics";
import { clearCoverRegistry } from "@/features/covers";
import { useSearchHistoryStore } from "@/features/search/store/searchHistoryStore";
import { initConnectivity } from "@/features/connectivity";

export function initMainWindowServices() {
  registerStorageFeatureHooks({
    clearCoverRegistry,
    clearSearchHistory: () => useSearchHistoryStore.getState().clearHistory(),
    getLyricsStats: () => lyricsCache.getStats(),
    clearLyricsCache: () => lyricsCache.clear(),
    deleteLyricsCacheTrack: (trackId) => lyricsCache.delete(trackId),
    getSavedClaimedTrackIds: () =>
      useSavedTracksStore.getState().records.map((record) => record.trackId),
    removeAllLocalTracks: () => useLocalLibraryStore.getState().removeAll(),
    removeAllSavedTracks: () => useSavedTracksStore.getState().removeAll(),
    removeSharedSavedTracks: () =>
      useSavedTracksStore.getState().removeShared(),
    removeCachedTrack: (trackId) =>
      useCachedTracksStore.getState().remove(trackId),
  });
  initTelemetry();
  initClientVisitorSession();
  initConnectivity();
  initSavedTracks();
  initEdgeKey(() => api.fetchEdgeKey());
  registerSignOutTask(forgetStorageAnalytics);
}
