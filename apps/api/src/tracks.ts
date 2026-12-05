import type { ApiTrack, Cover, Track, TrackArtist } from "@offy/contracts";
import {
  YOUTUBE_ID_RE,
  isUnknownArtistName,
  resolveTrackMeta,
  resolveTracksMeta,
} from "@offy/core";
import type { Sql } from "./db.js";
import { ApiError } from "./http.js";

const UNKNOWN_TITLE_RE = /^(?:unknown(?:\s+track)?|faixa\s+desconhecida)$/i;
const NEGATIVE_CACHE_TTL_MS = 5 * 60_000;
const NEGATIVE_CACHE_MAX = 5_000;
const READ_HEAL_BUDGET_MS = 4_500;
const READ_HEAL_MAX_INLINE_IDS = 150;
const READ_HEAL_MAX_INLINE_FALLBACK = 24;

const negativeHealCache = new Map<string, number>();
const inflightSingle = new Map<string, Promise<Track | null>>();
const backgroundQueue = new Set<string>();
let backgroundRunning = false;

function markNegative(id: string): void {
  if (negativeHealCache.size >= NEGATIVE_CACHE_MAX) {
    const oldest = negativeHealCache.keys().next().value;
    if (oldest !== undefined) negativeHealCache.delete(oldest);
  }
  negativeHealCache.set(id, Date.now() + NEGATIVE_CACHE_TTL_MS);
}

function isNegativelyCached(id: string): boolean {
  const until = negativeHealCache.get(id);
  if (!until) return false;
  if (Date.now() > until) {
    negativeHealCache.delete(id);
    return false;
  }
  return true;
}

export function isSafeHttpsUrl(value: unknown, maxLen = 1024): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLen) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function sanitizeCover(cover: unknown): Cover | undefined {
  if (!cover || typeof cover !== "object") return undefined;
  const candidate = cover as { url?: unknown; width?: unknown; height?: unknown };
  if (!isSafeHttpsUrl(candidate.url)) return undefined;
  return {
    url: candidate.url,
    width:
      typeof candidate.width === "number" && Number.isFinite(candidate.width)
        ? Math.max(0, Math.min(4096, Math.trunc(candidate.width)))
        : 0,
    height:
      typeof candidate.height === "number" && Number.isFinite(candidate.height)
        ? Math.max(0, Math.min(4096, Math.trunc(candidate.height)))
        : 0,
  };
}

export function isStubTrack(
  candidate: { id?: unknown; title?: unknown; artists?: unknown } | null | undefined,
): boolean {
  if (!candidate) return true;
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
  if (!id || !title || title === id || UNKNOWN_TITLE_RE.test(title)) return true;

  if (!Array.isArray(candidate.artists) || candidate.artists.length === 0) return true;
  return candidate.artists.every((a) => {
    const name = typeof a === "string" ? a : (a as { name?: unknown } | null)?.name;
    return isUnknownArtistName(name);
  });
}

export function sanitizeForCatalogWrite(track: Partial<Track> | null | undefined): Track | null {
  if (!track || typeof track !== "object") return null;
  const id = typeof track.id === "string" ? track.id.trim().slice(0, 128) : "";
  const title = typeof track.title === "string" ? track.title.trim().slice(0, 300) : "";
  if (!id || !title || title === id || UNKNOWN_TITLE_RE.test(title)) return null;

  const safeArtists: TrackArtist[] = Array.isArray(track.artists)
    ? track.artists
        .slice(0, 20)
        .map((a) => ({
          id: typeof a?.id === "string" && a.id.trim() ? a.id.trim().slice(0, 128) : "unknown",
          name: typeof a?.name === "string" ? a.name.trim().slice(0, 200) : "",
        }))
        .filter((a) => a.name.length > 0 && !isUnknownArtistName(a.name))
    : [];

  if (safeArtists.length === 0) return null;

  const safeAlbum =
    track.album && typeof track.album === "object"
      ? {
          id: typeof track.album.id === "string" ? track.album.id.slice(0, 128) : "",
          title: typeof track.album.title === "string" ? track.album.title.trim().slice(0, 250) : "",
        }
      : undefined;
  const safeCover = sanitizeCover(track.cover);

  return {
    id,
    title,
    artists: safeArtists,
    ...(safeAlbum && safeAlbum.title ? { album: safeAlbum } : {}),
    durationMs:
      typeof track.durationMs === "number" && Number.isFinite(track.durationMs)
        ? Math.max(0, Math.min(24 * 60 * 60 * 1000, Math.trunc(track.durationMs)))
        : 0,
    ...(safeCover ? { cover: safeCover } : {}),
    ...(track.explicit ? { explicit: true } : {}),
  };
}

export function trackCover(track: Track): Cover | undefined {
  return track.cover;
}

export function rowToTrack(row: any): ApiTrack {
  const artists = Array.isArray(row.artists) ? (row.artists as TrackArtist[]) : [];
  const album = row.album as { id: string; title: string } | null;
  return {
    type: "track",
    id: String(row.id),
    title: String(row.title),
    artists: artists.length > 0 ? artists : [{ id: "unknown", name: "Unknown Artist" }],
    ...(album ? { album } : {}),
    durationMs: Number(row.duration_ms ?? 0),
    ...(row.cover ? { cover: row.cover as Cover } : {}),
    ...(row.explicit ? { explicit: true } : {}),
  };
}

export function snapshotToTrack(snapshot: Track): ApiTrack {
  return { type: "track", ...snapshot };
}

/**
 * Batch-upserts valid tracks into Postgres, deterministically sorted by `id` asc to prevent 40P01 deadlocks.
 * Never persists stubs and never regresses good metadata (title, artists with real IDs, duration_ms, album, cover, explicit).
 */
export async function upsertTracksBatch(
  sql: Sql,
  rawTracks: Track[],
  allowOverwrite = false,
): Promise<number> {
  const dedup = new Map<string, Track>();
  for (const raw of rawTracks) {
    const clean = sanitizeForCatalogWrite(raw);
    if (clean) dedup.set(clean.id, clean);
  }
  if (dedup.size === 0) return 0;

  // Sort deterministically by id asc to prevent Postgres 40P01 deadlock on concurrent batches
  const sorted = [...dedup.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const t of sorted) {
    negativeHealCache.delete(t.id);
  }

  const rows = sorted.map((t) => ({
    id: t.id,
    title: t.title,
    artists: t.artists,
    album: t.album ?? null,
    duration_ms: t.durationMs,
    cover: t.cover ?? null,
    explicit: Boolean(t.explicit),
    payload: t,
  }));

  if (allowOverwrite) {
    await sql`
      insert into tracks (id, title, artists, album, duration_ms, cover, explicit, payload, refreshed_at)
      select
        r.id, r.title, r.artists, r.album, r.duration_ms, r.cover, r.explicit, r.payload, now()
      from jsonb_to_recordset(${sql.json(rows as any)}) as r(
        id text,
        title text,
        artists jsonb,
        album jsonb,
        duration_ms integer,
        cover jsonb,
        explicit boolean,
        payload jsonb
      )
      on conflict (id) do update set
        title = excluded.title,
        artists = case
          when (
            tracks.title = tracks.id
            or jsonb_typeof(tracks.artists) <> 'array'
            or jsonb_array_length(tracks.artists) = 0
            or not exists (
              select 1 from jsonb_array_elements(tracks.artists) a
              where nullif(btrim(a->>'name'), '') is not null
                and lower(btrim(a->>'name')) not in ('unknown artist', 'unknown', 'artista desconhecido')
            )
            or exists (
              select 1 from jsonb_array_elements(excluded.artists) ea
              where nullif(btrim(ea->>'id'), '') is not null and lower(btrim(ea->>'id')) <> 'unknown'
            )
          ) then excluded.artists
          else tracks.artists
        end,
        album = coalesce(excluded.album, tracks.album),
        duration_ms = case
          when excluded.duration_ms > 0 then excluded.duration_ms
          else tracks.duration_ms
        end,
        cover = coalesce(excluded.cover, tracks.cover),
        explicit = tracks.explicit or excluded.explicit,
        payload = excluded.payload,
        refreshed_at = now()
    `;
  } else {
    await sql`
      insert into tracks (id, title, artists, album, duration_ms, cover, explicit, payload, refreshed_at)
      select
        r.id, r.title, r.artists, r.album, r.duration_ms, r.cover, r.explicit, r.payload, now()
      from jsonb_to_recordset(${sql.json(rows as any)}) as r(
        id text,
        title text,
        artists jsonb,
        album jsonb,
        duration_ms integer,
        cover jsonb,
        explicit boolean,
        payload jsonb
      )
      on conflict (id) do update set
        title = case
          when tracks.title = tracks.id or btrim(tracks.title) = '' then excluded.title
          else tracks.title
        end,
        artists = case
          when (
            tracks.title = tracks.id
            or btrim(tracks.title) = ''
            or jsonb_typeof(tracks.artists) <> 'array'
            or jsonb_array_length(tracks.artists) = 0
            or not exists (
              select 1 from jsonb_array_elements(tracks.artists) a
              where nullif(btrim(a->>'name'), '') is not null
                and lower(btrim(a->>'name')) not in ('unknown artist', 'unknown', 'artista desconhecido')
            )
          ) then excluded.artists
          else tracks.artists
        end,
        album = coalesce(tracks.album, excluded.album),
        duration_ms = case
          when tracks.duration_ms <= 0 and excluded.duration_ms > 0 then excluded.duration_ms
          else tracks.duration_ms
        end,
        cover = coalesce(tracks.cover, excluded.cover),
        explicit = tracks.explicit or excluded.explicit,
        payload = case
          when tracks.title = tracks.id or btrim(tracks.title) = '' then excluded.payload
          else tracks.payload
        end,
        refreshed_at = now()
      where tracks.title = tracks.id
         or btrim(tracks.title) = ''
         or jsonb_typeof(tracks.artists) <> 'array'
         or jsonb_array_length(tracks.artists) = 0
         or not exists (
           select 1 from jsonb_array_elements(tracks.artists) a
           where nullif(btrim(a->>'name'), '') is not null
             and lower(btrim(a->>'name')) not in ('unknown artist', 'unknown', 'artista desconhecido')
         )
         or (tracks.duration_ms <= 0 and excluded.duration_ms > 0)
         or (tracks.cover is null and excluded.cover is not null)
         or (tracks.album is null and excluded.album is not null)
    `;
  }

  return sorted.length;
}

export async function upsertTrack(sql: Sql, rawTrack: Track, allowOverwrite = false): Promise<void> {
  await upsertTracksBatch(sql, [rawTrack], allowOverwrite);
}

export async function upsertTracks(sql: Sql, tracks: Track[], allowOverwrite = false): Promise<void> {
  await upsertTracksBatch(sql, tracks, allowOverwrite);
}

async function resolveSingleCoalesced(id: string): Promise<{ track: Track | null; notFound: boolean }> {
  const existing = inflightSingle.get(id);
  if (existing) {
    const track = await existing;
    return { track, notFound: false };
  }
  let notFound = false;
  const task = resolveTrackMeta(id)
    .then((res) => {
      notFound = res.notFound;
      return res.track;
    })
    .finally(() => {
      inflightSingle.delete(id);
    });
  inflightSingle.set(id, task);
  const track = await task;
  return { track, notFound };
}

/**
 * Ensures a track exists in `tracks` with valid (non-stub) metadata.
 * NEVER inserts a stub row (`title = id` / `Unknown Artist`).
 */
export async function ensureTrack(sql: Sql, rawId: string, snapshot?: Track | null): Promise<void> {
  const id = rawId.trim().slice(0, 128);
  if (!id) throw new ApiError(400, "TRACK_REQUIRED", "TRACK_REQUIRED");

  const validSnapshot =
    snapshot && (!snapshot.id || snapshot.id.trim() === id)
      ? sanitizeForCatalogWrite({ ...snapshot, id })
      : null;

  const [existing] = await sql`
    select id, title, artists, album, duration_ms, cover
    from tracks where id = ${id} limit 1
  `;

  if (existing && !isStubTrack(existing)) {
    if (
      validSnapshot &&
      ((Number(existing.duration_ms ?? 0) <= 0 && validSnapshot.durationMs > 0) ||
        (!existing.cover && validSnapshot.cover) ||
        (!existing.album && validSnapshot.album))
    ) {
      await upsertTrack(sql, validSnapshot, false);
    }
    return;
  }

  if (validSnapshot) {
    await upsertTrack(sql, validSnapshot, false);
    return;
  }

  if (YOUTUBE_ID_RE.test(id)) {
    const { track, notFound } = await resolveSingleCoalesced(id);
    if (track) {
      await upsertTrack(sql, track, true);
      return;
    }
    if (notFound) {
      markNegative(id);
      throw new ApiError(404, "TRACK_NOT_FOUND", "TRACK_NOT_FOUND");
    }
  }

  throw new ApiError(503, "TRACK_LOOKUP_UNAVAILABLE", "TRACK_LOOKUP_UNAVAILABLE");
}

export interface EnsureTracksInput {
  id: string;
  snapshot?: Track | null;
}

export interface EnsureTracksResult {
  resolvedIds: Set<string>;
  rejectedIds: string[];
}

/**
 * Batch-ensures tracks exist with valid metadata without creating stubs.
 */
export async function ensureTracks(
  sql: Sql,
  inputs: EnsureTracksInput[],
): Promise<EnsureTracksResult> {
  const byId = new Map<string, Track | null>();
  for (const item of inputs) {
    const id = item.id.trim().slice(0, 128);
    if (!id) continue;
    const validSnap =
      item.snapshot && (!item.snapshot.id || item.snapshot.id.trim() === id)
        ? sanitizeForCatalogWrite({ ...item.snapshot, id })
        : null;
    if (!byId.has(id) || (validSnap && !byId.get(id))) {
      byId.set(id, validSnap);
    }
  }

  const allIds = [...byId.keys()];
  const resolvedIds = new Set<string>();
  const rejectedIds: string[] = [];
  if (allIds.length === 0) return { resolvedIds, rejectedIds };

  const existingRows = await sql`
    select id, title, artists, album, duration_ms, cover
    from tracks
    where id = any(${sql.array(allIds, 25)}::text[])
  `;
  const existingMap = new Map<string, any>();
  for (const row of existingRows) {
    existingMap.set(String(row.id), row);
  }

  const snapshotsToUpsert: Track[] = [];
  const needRemoteIds: string[] = [];

  for (const id of allIds) {
    const row = existingMap.get(id);
    const snap = byId.get(id) ?? null;

    if (row && !isStubTrack(row)) {
      resolvedIds.add(id);
      if (
        snap &&
        ((Number(row.duration_ms ?? 0) <= 0 && snap.durationMs > 0) ||
          (!row.cover && snap.cover) ||
          (!row.album && snap.album))
      ) {
        snapshotsToUpsert.push(snap);
      }
      continue;
    }

    if (snap) {
      snapshotsToUpsert.push(snap);
      resolvedIds.add(id);
      continue;
    }

    if (YOUTUBE_ID_RE.test(id)) {
      needRemoteIds.push(id);
    } else {
      rejectedIds.push(id);
    }
  }

  if (snapshotsToUpsert.length > 0) {
    await upsertTracksBatch(sql, snapshotsToUpsert, false);
  }

  if (needRemoteIds.length > 0) {
    const batch = await resolveTracksMeta(needRemoteIds, {
      budgetMs: 25_000,
      maxFallbackIndividual: 100,
    });
    if (batch.resolved.size > 0) {
      await upsertTracksBatch(sql, [...batch.resolved.values()], true);
      for (const id of batch.resolved.keys()) {
        resolvedIds.add(id);
      }
    }
    for (const id of batch.notFoundIds) {
      markNegative(id);
      rejectedIds.push(id);
    }
    for (const id of batch.transientFailedIds) {
      rejectedIds.push(id);
    }
    for (const id of batch.skippedByBudgetIds) {
      rejectedIds.push(id);
    }
    if (resolvedIds.size === 0 && batch.notFoundIds.size === 0 && needRemoteIds.length > 0) {
      throw new ApiError(503, "TRACK_LOOKUP_UNAVAILABLE", "TRACK_LOOKUP_UNAVAILABLE");
    }
  }

  return { resolvedIds, rejectedIds };
}

function scheduleBackgroundHeal(sql: Sql, ids: string[]): void {
  for (const id of ids) {
    if (YOUTUBE_ID_RE.test(id) && !isNegativelyCached(id)) {
      backgroundQueue.add(id);
    }
  }
  if (backgroundRunning || backgroundQueue.size === 0) return;
  backgroundRunning = true;
  void (async () => {
    try {
      while (backgroundQueue.size > 0) {
        const chunk = [...backgroundQueue].slice(0, 50);
        for (const id of chunk) backgroundQueue.delete(id);
        const res = await resolveTracksMeta(chunk, {
          budgetMs: 15_000,
          maxFallbackIndividual: 50,
        });
        if (res.resolved.size > 0) {
          await upsertTracksBatch(sql, [...res.resolved.values()], true);
        }
        for (const id of res.notFoundIds) markNegative(id);
        for (const id of res.transientFailedIds) markNegative(id);
      }
    } catch {
      // ignore background heal errors
    } finally {
      backgroundRunning = false;
    }
  })();
}

/**
 * Self-heals stub track rows on read (`playlists`, `likes`, `history`, etc.).
 * Persists healed rows to Postgres and merges them into the returned array.
 */
export async function healTrackRows<T extends Record<string, any>>(
  sql: Sql,
  rows: T[],
  options?: { budgetMs?: number },
): Promise<{ rows: T[]; healedCount: number }> {
  const stubIds: string[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const id = typeof row?.id === "string" ? row.id.trim() : "";
    if (!id || seen.has(id)) continue;
    if (isStubTrack(row) && YOUTUBE_ID_RE.test(id) && !isNegativelyCached(id)) {
      seen.add(id);
      stubIds.push(id);
    }
  }

  if (stubIds.length === 0) {
    return { rows, healedCount: 0 };
  }

  const inlineIds = stubIds.slice(0, READ_HEAL_MAX_INLINE_IDS);
  const overflowIds = stubIds.slice(READ_HEAL_MAX_INLINE_IDS);
  if (overflowIds.length > 0) {
    scheduleBackgroundHeal(sql, overflowIds);
  }

  try {
    const res = await resolveTracksMeta(inlineIds, {
      budgetMs: options?.budgetMs ?? READ_HEAL_BUDGET_MS,
      maxFallbackIndividual: READ_HEAL_MAX_INLINE_FALLBACK,
    });

    for (const id of res.notFoundIds) markNegative(id);
    for (const id of res.transientFailedIds) markNegative(id);
    if (res.skippedByBudgetIds.length > 0) {
      scheduleBackgroundHeal(sql, res.skippedByBudgetIds);
    }

    if (res.resolved.size === 0) {
      return { rows, healedCount: 0 };
    }

    await upsertTracksBatch(sql, [...res.resolved.values()], true);

    const merged = rows.map((row) => {
      const id = typeof row?.id === "string" ? row.id.trim() : "";
      const healed = res.resolved.get(id);
      if (!healed) return row;
      return {
        ...row,
        title: healed.title,
        artists: healed.artists,
        album: healed.album ?? row.album ?? null,
        duration_ms: healed.durationMs > 0 ? healed.durationMs : Number(row.duration_ms ?? 0),
        cover: healed.cover ?? row.cover ?? null,
        explicit: Boolean(row.explicit || healed.explicit),
      };
    });

    return { rows: merged, healedCount: res.resolved.size };
  } catch {
    return { rows, healedCount: 0 };
  }
}

export async function likableIds(sql: Sql, userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await sql`
    select track_id from likes where user_id = ${userId} and track_id in ${sql(ids)}
  `;
  return new Set(rows.map((row: any) => String(row.track_id)));
}
