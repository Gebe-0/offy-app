import { mediaUrl } from "./media";

import type { Track as ContractTrack } from "../contracts";
import type { Track } from "../types";

const UNKNOWN_ARTIST_RE = /^(?:unknown(?:\s+artist)?|artista\s+desconhecido)$/i;
const UNKNOWN_TITLE_RE = /^(?:unknown(?:\s+track)?|faixa\s+desconhecida)$/i;
const MAX_KNOWN_TRACKS = 2000;

const knownTracks = new Map<string, Track>();

export function isPlaceholderArtistName(
  name: string | null | undefined,
): boolean {
  return !name || !name.trim() || UNKNOWN_ARTIST_RE.test(name.trim());
}

export function isTrackStub(
  track:
    Pick<Track, "id" | "title" | "artists" | "artistList"> | null | undefined,
): boolean {
  if (!track) return true;
  const id = track.id?.trim() ?? "";
  const title = track.title?.trim() ?? "";
  if (!id || !title || title === id || UNKNOWN_TITLE_RE.test(title))
    return true;

  if (Array.isArray(track.artistList) && track.artistList.length > 0) {
    return track.artistList.every((a) => isPlaceholderArtistName(a?.name));
  }
  const names = (track.artists ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) return true;
  return names.every((n) => isPlaceholderArtistName(n));
}

export function rememberClientTrack(track: Track | null | undefined): void {
  if (!track || isTrackStub(track)) return;
  if (knownTracks.has(track.id)) {
    knownTracks.delete(track.id);
  } else if (knownTracks.size >= MAX_KNOWN_TRACKS) {
    const oldest = knownTracks.keys().next().value;
    if (oldest !== undefined) knownTracks.delete(oldest);
  }
  knownTracks.set(track.id, track);
}

export function getKnownClientTrack(id: string): Track | undefined {
  if (!id) return undefined;
  const found = knownTracks.get(id);
  if (!found) return undefined;
  knownTracks.delete(id);
  knownTracks.set(id, found);
  return found;
}

export function getKnownContractTrack(id: string): ContractTrack | undefined {
  const known = getKnownClientTrack(id);
  return known ? toContractTrack(known) : undefined;
}

export function clearKnownClientTracks(): void {
  knownTracks.clear();
}

// the view model the ui renders from an api / catalog Track: artists as one
// string plus the list, the cover url, 0 for an unknown duration
export function toClientTrack(source: ContractTrack | null | undefined): Track {
  if (!source) {
    return {
      id: "",
      title: "",
      artists: "",
      coverUrl: "",
      durationMs: 0,
      playCount: 0,
    };
  }

  const rawSourceArtists = source.artists as unknown;
  const rawArtists = Array.isArray(rawSourceArtists)
    ? rawSourceArtists
    : typeof rawSourceArtists === "string" && rawSourceArtists.trim()
      ? [rawSourceArtists]
      : [];

  const artistList = rawArtists.map((artist) => {
    if (typeof artist === "string") {
      return { id: "", name: artist };
    }
    const item = artist as
      { id?: string | null; name?: string } | null | undefined;
    return {
      id: item?.id ?? "",
      name: item?.name ?? "",
    };
  });

  const artistsString =
    typeof rawSourceArtists === "string"
      ? rawSourceArtists
      : artistList
          .map((artist) => artist.name)
          .filter(Boolean)
          .join(", ");

  const rawCoverUrl = (source as Record<string, unknown>).coverUrl;

  const built: Track = {
    id: source.id ?? "",
    title: source.title ?? "",
    artists: artistsString,
    artistList: artistList.length > 0 ? artistList : undefined,
    artistId: artistList.find((artist) => artist.id && artist.id !== "unknown")
      ?.id,
    coverUrl: source.cover
      ? mediaUrl(source.cover.url)
      : typeof rawCoverUrl === "string"
        ? rawCoverUrl
        : "",
    durationMs: source.durationMs ?? 0,
    playCount: 0,
    ...(source.plays !== undefined ? { plays: source.plays } : {}),
    explicit: source.explicit,
    ...(source.audioVariant ? { audioVariant: source.audioVariant } : {}),
    ...(source.unavailable ? { unavailable: true } : {}),
    album: source.album,
  };

  if (isTrackStub(built)) {
    const known = getKnownClientTrack(built.id);
    if (known) return known;
  } else {
    rememberClientTrack(built);
  }

  return built;
}

export function toContractTrack(track: Track): ContractTrack | undefined {
  if (isTrackStub(track)) return undefined;
  const title = track.title.trim();
  const artists =
    track.artistList && track.artistList.length > 0
      ? track.artistList
          .filter((a) => !isPlaceholderArtistName(a.name))
          .map((a) => ({
            id: a.id && a.id !== "unknown" ? a.id : null,
            name: a.name.trim(),
          }))
      : track.artists
          .split(",")
          .map((name) => name.trim())
          .filter((name) => !isPlaceholderArtistName(name))
          .map((name) => ({ id: null, name }));
  if (artists.length === 0) return undefined;

  const safeCoverUrl =
    typeof track.coverUrl === "string" &&
    (track.coverUrl.startsWith("https://") ||
      track.coverUrl.startsWith("http://"))
      ? track.coverUrl
      : undefined;

  return {
    id: track.id,
    title,
    artists,
    durationMs: track.durationMs > 0 ? Math.round(track.durationMs) : null,
    ...(track.album?.id && track.album?.title
      ? { album: { id: track.album.id, title: track.album.title } }
      : {}),
    ...(safeCoverUrl
      ? { cover: { url: safeCoverUrl, width: null, height: null } }
      : {}),
    ...(track.explicit !== undefined ? { explicit: track.explicit } : {}),
  };
}
