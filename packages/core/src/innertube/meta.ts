export interface VideoMeta {
  id: string;
  title: string;
  artists: string;
  artistId?: string;
  durationMs: number;
  coverUrl?: string;
  album?: { id: string; title: string };
}

const UNKNOWN_ARTIST_RE = /^(?:unknown(?:\s+artist)?|artista\s+desconhecido)$/i;

export function metaFromPlayerResponse(response: unknown): VideoMeta | null {
  const details = (response as any)?.videoDetails;
  if (!details?.videoId) return null;
  const id = String(details.videoId).trim();
  const title = typeof details.title === "string" ? details.title.trim() : "";
  if (!id || !title || title === id) return null;

  const rawAuthor = typeof details.author === "string" ? details.author : "";
  const artists = rawAuthor.replace(/\s*-\s*Topic$/i, "").trim();
  if (!artists || UNKNOWN_ARTIST_RE.test(artists)) return null;

  const thumbnails: any[] = details.thumbnail?.thumbnails ?? [];
  const cover = thumbnails.length > 0 ? thumbnails[thumbnails.length - 1]?.url : undefined;
  const artistId =
    typeof details.channelId === "string" && details.channelId.trim()
      ? details.channelId.trim()
      : undefined;

  const lengthSeconds = Number(details.lengthSeconds ?? 0);
  return {
    id,
    title,
    artists,
    ...(artistId ? { artistId } : {}),
    durationMs: Number.isFinite(lengthSeconds) ? Math.max(0, Math.round(lengthSeconds * 1000)) : 0,
    coverUrl: cover,
  };
}
