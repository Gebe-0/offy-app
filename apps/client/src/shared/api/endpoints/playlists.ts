import { ApiError } from "../apiError";
import { call } from "../call";
import { request } from "../http/request";
import { DEFAULT_TIMEOUT_MS } from "../http/fetchWithTimeout";
import { isLocalTrackId } from "@/shared/media/local";
import { getKnownContractTrack, toContractTrack } from "../track";
import type {
  AddItemsResult,
  ApiBody,
  ApiRoute,
  Track as ContractTrack,
  UserPlaylist,
  UserPlaylistDetails,
} from "@/shared/contracts";
import type { Track as ClientTrack } from "@/shared/types";

export type UserPlaylistRead =
  | { notModified: true }
  | ({ notModified: false; etag?: string } & UserPlaylistDetails);

export interface PublicPlaylistSearchItem {
  playlist: UserPlaylist;
  owner: {
    username: string | null;
    displayName: string | null;
    avatarUrl: string | null;
  };
}

const ADD_ITEMS = "POST /v1/playlists/:playlistId/items" satisfies ApiRoute;
// ids per append of a bulk add: the api reads each from youtube music or soundcloud
const ADD_CHUNK = 500;
const LOOKUP_RETRIES = 2;
const LOOKUP_RETRY_MS = 1_500;

function addItems(
  playlistId: string,
  tracks: ApiBody<typeof ADD_ITEMS>["tracks"],
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<AddItemsResult> {
  return call(
    ADD_ITEMS,
    { params: { playlistId }, body: { tracks } },
    { timeoutMs },
  );
}

async function addWithRetry(
  playlistId: string,
  tracks: ApiBody<typeof ADD_ITEMS>["tracks"],
): Promise<AddItemsResult> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await addItems(playlistId, tracks, 60_000);
    } catch (error) {
      const unavailable =
        error instanceof ApiError && error.code === "TRACK_LOOKUP_UNAVAILABLE";
      if (!unavailable || attempt >= LOOKUP_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, LOOKUP_RETRY_MS));
    }
  }
}

export const playlistsApi = {
  searchPublicPlaylists(
    q: string,
    limit = 20,
  ): Promise<{ items: PublicPlaylistSearchItem[] }> {
    const params = new URLSearchParams({ q, limit: String(limit) });
    return request({
      method: "GET",
      path: `/v1/playlists?${params.toString()}`,
      allowRefresh: false,
    }) as Promise<{ items: PublicPlaylistSearchItem[] }>;
  },

  listPlaylists(): Promise<{ items: UserPlaylist[] }> {
    return call("GET /v1/me/playlists");
  },

  async readUserPlaylist(
    id: string,
    options: { limit?: number; etag?: string } = {},
  ): Promise<UserPlaylistRead> {
    let status = 200;
    let etag: string | undefined;
    const body = await call(
      "GET /v1/playlists/:playlistId",
      {
        params: { playlistId: id },
        query: { limit: options.limit || undefined },
      },
      {
        ...(options.etag ? { headers: { "If-None-Match": options.etag } } : {}),
        onResponse: (res) => {
          status = res.status;
          etag = res.headers?.get?.("etag") ?? undefined;
        },
      },
    );
    if (status === 304 || !body) return { notModified: true };
    return { notModified: false, etag, ...body };
  },

  copyPlaylist(id: string): Promise<UserPlaylist> {
    return call("POST /v1/playlists/:playlistId/copies", {
      params: { playlistId: id },
    });
  },

  createPlaylist(
    input: ApiBody<"POST /v1/me/playlists">,
  ): Promise<UserPlaylist> {
    return call("POST /v1/me/playlists", { body: input });
  },

  updatePlaylist(
    id: string,
    input: ApiBody<"PATCH /v1/playlists/:playlistId">,
  ): Promise<UserPlaylist> {
    return call("PATCH /v1/playlists/:playlistId", {
      params: { playlistId: id },
      body: input,
    });
  },

  // public: anyone signed in can open it and its share link; private: owner only
  setPlaylistVisibility(id: string, isPublic: boolean): Promise<UserPlaylist> {
    return call("PUT /v1/playlists/:playlistId/visibility", {
      params: { playlistId: id },
      body: { public: isPublic },
    });
  },

  async deletePlaylist(id: string): Promise<void> {
    await call("DELETE /v1/playlists/:playlistId", {
      params: { playlistId: id },
    });
  },

  async addPlaylistTrack(
    playlistId: string,
    trackOrId: string | ContractTrack | ClientTrack,
  ): Promise<AddItemsResult> {
    const trackId = typeof trackOrId === "string" ? trackOrId : trackOrId.id;
    if (isLocalTrackId(trackId))
      throw new Error("Local tracks stay on this device");
    const snapshot =
      typeof trackOrId === "string"
        ? getKnownContractTrack(trackId)
        : "coverUrl" in trackOrId
          ? (toContractTrack(trackOrId) ?? getKnownContractTrack(trackId))
          : trackOrId;
    return addItems(playlistId, [
      (snapshot ? { ...snapshot, id: trackId } : { id: trackId }) as any,
    ]);
  },

  /**
   * Appends many tracks in order (the playlist import), 500 per request; sends full track snapshots
   * whenever available so the API never has to fall back to stub metadata.
   */
  async addPlaylistTracks(
    playlistId: string,
    items: ReadonlyArray<string | ContractTrack | ClientTrack>,
  ): Promise<AddItemsResult> {
    let total: AddItemsResult | undefined;
    for (let start = 0; start < items.length; start += ADD_CHUNK) {
      const chunk = items.slice(start, start + ADD_CHUNK).map((entry) => {
        if (typeof entry === "string") {
          const snap = getKnownContractTrack(entry);
          return (snap ? { ...snap, id: entry } : { id: entry }) as any;
        }
        const id = entry.id;
        const snap =
          "coverUrl" in entry
            ? (toContractTrack(entry) ?? getKnownContractTrack(id))
            : entry;
        return (snap ? { ...snap, id } : { id }) as any;
      });
      const result = await addWithRetry(playlistId, chunk);
      total = total
        ? {
            added: total.added + result.added,
            duplicates: total.duplicates + result.duplicates,
            rejected: total.rejected + result.rejected,
            overLimit: total.overLimit + result.overLimit,
            playlist: result.playlist,
          }
        : result;
    }
    if (!total) throw new Error("No tracks to add");
    return total;
  },
  async removePlaylistItem(playlistId: string, itemId: string): Promise<void> {
    try {
      await call("DELETE /v1/playlists/:playlistId/items/:itemId", {
        params: { playlistId, itemId },
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === "ITEM_NOT_FOUND") return;
      throw err;
    }
  },

  movePlaylistItem(
    playlistId: string,
    itemId: string,
    beforeItemId: string | null,
    revision: number,
  ): Promise<UserPlaylist> {
    return call("POST /v1/playlists/:playlistId/items/:itemId/move", {
      params: { playlistId, itemId },
      body: { beforeItemId, revision },
    });
  },
};
