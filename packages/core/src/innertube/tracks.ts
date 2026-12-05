import type { Track } from "@offy/contracts";
import { postInnertube } from "./client.js";
import { CATALOG_PROFILE } from "./profiles.js";
import { fetchVideoMeta } from "./playback.js";

export const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const UNKNOWN_ARTIST_RE = /^(?:unknown(?:\s+artist)?|artista\s+desconhecido)$/i;
const UNKNOWN_TITLE_RE = /^(?:unknown(?:\s+track)?|faixa\s+desconhecida)$/i;
const DURATION_TEXT_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const YEAR_TEXT_RE = /^\d{4}$/;

export function isUnknownArtistName(name: unknown): boolean {
  return typeof name !== "string" || !name.trim() || UNKNOWN_ARTIST_RE.test(name.trim());
}

export function isValidTrackMetadata(track: Track | null | undefined): track is Track {
  if (!track) return false;
  const id = typeof track.id === "string" ? track.id.trim() : "";
  const title = typeof track.title === "string" ? track.title.trim() : "";
  if (!id || !title || title === id || UNKNOWN_TITLE_RE.test(title)) return false;
  return Array.isArray(track.artists) && track.artists.some((a) => !isUnknownArtistName(a?.name));
}

function parseDurationMs(text: string): number {
  const parts = text
    .trim()
    .split(":")
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  return 0;
}

function safeHttps(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  const trimmed = url.trim();
  return trimmed.startsWith("https://") ? trimmed : undefined;
}

function parseQueueItem(raw: any): Track | null {
  const wrapper = raw?.content?.playlistPanelVideoWrapperRenderer;
  const renderer =
    wrapper?.primaryRenderer?.playlistPanelVideoRenderer ??
    raw?.content?.playlistPanelVideoRenderer ??
    raw?.playlistPanelVideoRenderer;
  if (!renderer?.videoId) return null;

  const id = String(renderer.videoId).trim();
  const titleRuns: any[] = renderer.title?.runs ?? [];
  const title = titleRuns.map((r) => String(r?.text ?? "")).join("").trim();
  if (!id || !title || title === id) return null;

  const bylineRuns: any[] = renderer.longBylineText?.runs ?? renderer.shortBylineText?.runs ?? [];
  const artists: Array<{ id: string; name: string }> = [];
  let album: { id: string; title: string } | undefined;

  for (const run of bylineRuns) {
    const text = String(run?.text ?? "").trim();
    if (!text || text === "•" || text === "," || text === "&" || DURATION_TEXT_RE.test(text) || YEAR_TEXT_RE.test(text)) {
      continue;
    }
    const browse = run?.navigationEndpoint?.browseEndpoint;
    const pageType = String(
      browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType ?? "",
    );
    const browseId = typeof browse?.browseId === "string" ? browse.browseId.trim() : "";

    if (pageType === "MUSIC_PAGE_TYPE_ALBUM" && browseId) {
      album = { id: browseId, title: text };
      continue;
    }
    if (
      pageType === "MUSIC_PAGE_TYPE_ARTIST" ||
      pageType === "MUSIC_PAGE_TYPE_USER_CHANNEL" ||
      browseId.startsWith("UC")
    ) {
      if (!isUnknownArtistName(text)) {
        artists.push({ id: browseId || "unknown", name: text });
      }
    }
  }

  // Fallback: first non-separator run before album/duration
  if (artists.length === 0) {
    for (const run of bylineRuns) {
      const text = String(run?.text ?? "").trim();
      if (!text || text === "•" || DURATION_TEXT_RE.test(text) || YEAR_TEXT_RE.test(text)) {
        if (text === "•") break;
        continue;
      }
      const cleaned = text.replace(/\s*-\s*Topic$/i, "").trim();
      if (!isUnknownArtistName(cleaned) && !/views|plays|visualizações/i.test(cleaned)) {
        artists.push({ id: "unknown", name: cleaned });
        break;
      }
    }
  }

  if (artists.length === 0) return null;

  const durationText = String(renderer.lengthText?.runs?.[0]?.text ?? "");
  const durationMs = parseDurationMs(durationText);

  const thumbs: any[] = renderer.thumbnail?.thumbnails ?? [];
  const bestThumb = thumbs.length > 0 ? safeHttps(thumbs[thumbs.length - 1]?.url) : undefined;
  const coverUrl = bestThumb ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

  const badges: any[] = renderer.badges ?? [];
  const explicit = badges.some(
    (b) => b?.musicInlineBadgeRenderer?.icon?.iconType === "MUSIC_EXPLICIT_BADGE",
  );

  const track: Track = {
    id,
    title,
    artists,
    ...(album ? { album } : {}),
    durationMs,
    cover: { url: coverUrl, width: 544, height: 544 },
    explicit,
  };
  return isValidTrackMetadata(track) ? track : null;
}

async function fetchYoutubeOEmbed(
  videoId: string,
  signal?: AbortSignal,
): Promise<{ status: "ok"; track: Track } | { status: "not_found" | "embed_disabled" | "transient" }> {
  const timeoutSignal = AbortSignal.timeout(3_000);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(
      `https://www.youtube.com/watch?v=${videoId}`,
    )}&format=json`;
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: effectiveSignal,
    });
    if (res.status === 404 || res.status === 400) {
      return { status: "not_found" };
    }
    if (res.status === 401 || res.status === 403) {
      return { status: "embed_disabled" };
    }
    if (!res.ok) {
      return { status: "transient" };
    }
    const data = (await res.json()) as {
      title?: unknown;
      author_name?: unknown;
      thumbnail_url?: unknown;
    };
    const title = typeof data.title === "string" ? data.title.trim() : "";
    const rawAuthor = typeof data.author_name === "string" ? data.author_name : "";
    const artist = rawAuthor.replace(/\s*-\s*Topic$/i, "").trim();
    if (!title || title === videoId || isUnknownArtistName(artist)) {
      return { status: "transient" };
    }
    const thumb = safeHttps(data.thumbnail_url) ?? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const track: Track = {
      id: videoId,
      title,
      artists: [{ id: "unknown", name: artist }],
      durationMs: 0,
      cover: { url: thumb, width: 480, height: 360 },
      explicit: false,
    };
    return isValidTrackMetadata(track) ? { status: "ok", track } : { status: "transient" };
  } catch {
    return { status: "transient" };
  }
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await fn(items[idx]);
    }
  });
  await Promise.all(workers);
}

export interface BatchResolveResult {
  resolved: Map<string, Track>;
  notFoundIds: Set<string>;
  transientFailedIds: Set<string>;
  skippedByBudgetIds: string[];
}

export interface ResolveTracksOptions {
  signal?: AbortSignal;
  budgetMs?: number;
  maxFallbackIndividual?: number;
}

export async function resolveTracksMeta(
  rawIds: string[],
  options: ResolveTracksOptions = {},
): Promise<BatchResolveResult> {
  const resolved = new Map<string, Track>();
  const notFoundIds = new Set<string>();
  const transientFailedIds = new Set<string>();
  const skippedByBudgetIds: string[] = [];

  const uniqueYtIds = [...new Set(rawIds.map((id) => id.trim()).filter((id) => YOUTUBE_ID_RE.test(id)))];
  if (uniqueYtIds.length === 0) {
    return { resolved, notFoundIds, transientFailedIds, skippedByBudgetIds };
  }

  const deadline = Date.now() + (options.budgetMs ?? 12_000);
  const maxFallback = options.maxFallbackIndividual ?? 40;

  // Tier 1: YouTube Music music/get_queue in chunks of 50 (fast, rich metadata: album, artistId, durationMs)
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueYtIds.length; i += 50) {
    chunks.push(uniqueYtIds.slice(i, i + 50));
  }

  await runPool(chunks, 3, async (chunk) => {
    if (Date.now() >= deadline || options.signal?.aborted) return;
    try {
      const response = (await postInnertube(
        CATALOG_PROFILE,
        "music/get_queue",
        { videoIds: chunk },
        { signal: options.signal, timeoutMs: 5_000 },
      )) as any;
      const queueDatas: any[] = response?.queueDatas ?? [];
      for (const item of queueDatas) {
        const track = parseQueueItem(item);
        if (track && chunk.includes(track.id)) {
          resolved.set(track.id, track);
        }
      }
    } catch {
      // Fall through to Tier 2 (oEmbed)
    }
  });

  const missedAfterTier1 = uniqueYtIds.filter((id) => !resolved.has(id));
  if (missedAfterTier1.length === 0) {
    return { resolved, notFoundIds, transientFailedIds, skippedByBudgetIds };
  }

  // Tier 2: YouTube oEmbed (immune to datacenter IP bot-check) + Tier 3 fallback for embed_disabled
  const fallbackTargets = missedAfterTier1.slice(0, maxFallback);
  if (missedAfterTier1.length > maxFallback) {
    skippedByBudgetIds.push(...missedAfterTier1.slice(maxFallback));
  }

  await runPool(fallbackTargets, 5, async (id) => {
    if (Date.now() >= deadline || options.signal?.aborted) {
      skippedByBudgetIds.push(id);
      return;
    }
    const oe = await fetchYoutubeOEmbed(id, options.signal);
    if (oe.status === "ok") {
      resolved.set(id, oe.track);
      return;
    }
    if (oe.status === "not_found") {
      notFoundIds.add(id);
      return;
    }
    // Tier 3: fetchVideoMeta (InnerTube /player) for embed_disabled or transient oEmbed failures
    if (Date.now() < deadline && !options.signal?.aborted) {
      const meta = await fetchVideoMeta(id, options.signal).catch(() => null);
      if (meta && meta.title && meta.title !== id && !isUnknownArtistName(meta.artists)) {
        const track: Track = {
          id,
          title: meta.title,
          artists: [{ id: meta.artistId ?? "unknown", name: meta.artists }],
          durationMs: meta.durationMs,
          ...(meta.coverUrl && safeHttps(meta.coverUrl)
            ? { cover: { url: meta.coverUrl, width: 544, height: 544 } }
            : {}),
          explicit: false,
        };
        if (isValidTrackMetadata(track)) {
          resolved.set(id, track);
          return;
        }
      }
    }
    transientFailedIds.add(id);
  });

  return { resolved, notFoundIds, transientFailedIds, skippedByBudgetIds };
}

export async function resolveTrackMeta(
  videoId: string,
  signal?: AbortSignal,
): Promise<{ track: Track | null; notFound: boolean }> {
  const id = videoId.trim();
  if (!YOUTUBE_ID_RE.test(id)) return { track: null, notFound: false };
  const result = await resolveTracksMeta([id], {
    signal,
    budgetMs: 6_000,
    maxFallbackIndividual: 1,
  });
  return {
    track: result.resolved.get(id) ?? null,
    notFound: result.notFoundIds.has(id),
  };
}
