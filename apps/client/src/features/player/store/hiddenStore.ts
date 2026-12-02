import { create } from "zustand";
import {
  api,
  getAuthSession,
  type HiddenItem,
  type HiddenKind,
} from "@/shared/api";

interface HiddenState {
  userId: string | null;
  items: HiddenItem[];
  sync: (userId: string | null) => Promise<void>;
  hide: (
    kind: HiddenKind,
    track: {
      id: string;
      title: string;
      artist: string;
      durationMs?: number;
      coverUrl?: string;
    },
  ) => Promise<HiddenItem>;
  restore: (id: string) => Promise<void>;
}

const VERSION_TAGS =
  /(?<![\p{L}\p{N}])(slowed|sped up|speed up|reverb|remix|edit|version|extended|instrumental|acoustic|live|remaster(ed)?|prod\.?|feat\.?|ft\.?)(?![\p{L}\p{N}]).*$/u;

export function firstArtist(artists: string): string {
  return artists.split(", ")[0]?.trim() ?? "";
}

function artistKey(name: string): string {
  return name.toLowerCase().replace(/#\d+/gu, " ").replace(/\s+/gu, " ").trim();
}

function creditedInTitle(title: string): string[] {
  const parts = title.split(/\s[-–—]\s/u);
  return parts.length > 1
    ? parts[0]!.split(/,|&|\+|\sx\s|\sand\s|\sfeat\.?\s|\sft\.?\s/iu)
    : [];
}

function songKey(title: string, artist: string): string | null {
  const cleaned = title
    .toLowerCase()
    .replace(/[([{].*?[)\]}]/gu, " ")
    .replace(VERSION_TAGS, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!cleaned) return null;
  return `${artist
    .toLowerCase()
    .split(/[,&]| x | feat/u)[0]!
    .trim()}|${cleaned}`;
}

function initialUserId(): string | null {
  try {
    return getAuthSession()?.user?.id ?? null;
  } catch {
    return null;
  }
}

const bootUserId = initialUserId();
let accountVersion = 0;

export const useHiddenStore = create<HiddenState>((set, get) => ({
  userId: bootUserId,
  items: [],
  sync: async (userId) => {
    if (get().userId !== userId || !userId) {
      ++accountVersion;
      set({ userId, items: [] });
    }
    if (!userId) return;
    const version = accountVersion;
    const items = await api.listHidden();
    if (accountVersion === version && get().userId === userId) set({ items });
  },
  hide: async (kind, track) => {
    const { userId } = get();
    const version = accountVersion;
    const item = await api.hideFromRecommendations(kind, track);
    if (userId && accountVersion === version && get().userId === userId) {
      set((state) => ({
        items: [item, ...state.items.filter((other) => other.id !== item.id)],
      }));
    }
    return item;
  },
  restore: async (id) => {
    const { userId, items } = get();
    const version = accountVersion;
    const index = items.findIndex((item) => item.id === id);
    const removed = items[index];
    if (!userId || !removed) return;
    set({ items: items.filter((item) => item.id !== id) });
    try {
      await api.unhideFromRecommendations(id);
    } catch (error) {
      if (accountVersion === version && get().userId === userId) {
        set((state) => {
          if (state.items.some((item) => item.id === id)) return state;
          const next = [...state.items];
          next.splice(index, 0, removed);
          return { items: next };
        });
      }
      throw error;
    }
  },
}));

if (bootUserId) {
  void useHiddenStore
    .getState()
    .sync(bootUserId)
    .catch(() => undefined);
}

export function isHiddenTrack(
  track: { id: string; title: string; artists: string },
  items: HiddenItem[] = useHiddenStore.getState().items,
): boolean {
  if (items.length === 0) return false;
  const artist = firstArtist(track.artists);
  const song = songKey(track.title, artist);
  const names = [
    ...track.artists.split(", "),
    ...creditedInTitle(track.title),
  ].map(artistKey);
  return items.some((item) => {
    const hiddenArtist = item.track.artists[0]?.name ?? "";
    if (item.kind === "artist") return names.includes(artistKey(hiddenArtist));
    if (item.track.id === track.id) return true;
    return song !== null && songKey(item.track.title, hiddenArtist) === song;
  });
}
