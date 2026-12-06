import type { PlaybackStream } from "./formats.js";
import { postInnertube } from "./client.js";
import {
  extractAudioFormats,
  playabilityError,
  requiresBotCheck,
  selectBestAudioFormat,
  toPlaybackStream,
} from "./formats.js";
import { metaFromPlayerResponse, type VideoMeta } from "./meta.js";
import { PLAYBACK_PROFILES, type InnertubeProfile } from "./profiles.js";
import { resetVisitorData } from "./visitor.js";

const PROBE_OFFSET = 1_048_576 + 4096;
const PROBE_TIMEOUT_MS = 6000;
const CACHE_MAX_MS = 3 * 60 * 60 * 1000;
const COOLDOWN_MS = 5 * 60 * 1000;
const COOLDOWN_FAILURES = 3;

interface CacheEntry {
  stream: PlaybackStream;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const failures = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let lastWorkingProfile: InnertubeProfile | null = null;

export function resetPlaybackState(): void {
  cache.clear();
  failures.clear();
  cooldownUntil.clear();
  lastWorkingProfile = null;
}

async function fetchPlayer(videoId: string, profile: InnertubeProfile, signal?: AbortSignal): Promise<unknown> {
  return postInnertube(
    profile,
    "player",
    { videoId, contentCheckOk: true, racyCheckOk: true },
    { signal },
  );
}

async function reachable(url: string, contentLength?: number | null): Promise<boolean> {
  try {
    const probe = new URL(url);
    const offset =
      typeof contentLength === "number" && contentLength > PROBE_OFFSET ? PROBE_OFFSET : 0;
    probe.searchParams.set("range", `${offset}-${offset}`);
    const res = await fetch(probe, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  } catch {
    return false;
  }
}

function orderProfiles(profiles: readonly InnertubeProfile[]): readonly InnertubeProfile[] {
  if (!lastWorkingProfile) return profiles;
  return [lastWorkingProfile, ...profiles.filter((profile) => profile !== lastWorkingProfile)];
}

function isCoolingDown(profile: InnertubeProfile): boolean {
  const until = cooldownUntil.get(profile.name) ?? 0;
  return until > Date.now();
}

function noteFailure(profile: InnertubeProfile): void {
  const next = (failures.get(profile.name) ?? 0) + 1;
  failures.set(profile.name, next);
  if (next >= COOLDOWN_FAILURES) {
    cooldownUntil.set(profile.name, Date.now() + COOLDOWN_MS);
    failures.set(profile.name, 0);
  }
}

function noteSuccess(profile: InnertubeProfile): void {
  failures.set(profile.name, 0);
  cooldownUntil.delete(profile.name);
  lastWorkingProfile = profile;
}

const CACHE_MAX_ENTRIES = 200;

function remember(videoId: string, stream: PlaybackStream): void {
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  if (cache.size >= CACHE_MAX_ENTRIES && !cache.has(videoId)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  const expires = stream.expiresAt ? Date.parse(stream.expiresAt) : 0;
  const ttl = expires > now ? Math.max(60_000, expires - now - 150_000) : CACHE_MAX_MS;
  cache.set(videoId, { stream, expiresAt: now + Math.min(ttl, CACHE_MAX_MS) });
}

async function resolveWithProfile(
  videoId: string,
  profile: InnertubeProfile,
  signal?: AbortSignal,
): Promise<PlaybackStream> {
  let response = await fetchPlayer(videoId, profile, signal);
  if (requiresBotCheck(response)) {
    resetVisitorData();
    response = await fetchPlayer(videoId, profile, signal);
  }

  const error = playabilityError(response);
  if (error) throw new Error(`${profile.name}: ${error}`);

  const best = selectBestAudioFormat(extractAudioFormats(response));
  if (!best) throw new Error(`${profile.name}: no audio formats`);

  const stream = toPlaybackStream(best);
  if (!(await reachable(stream.url, stream.contentLength))) {
    throw new Error(`${profile.name}: stream url dead`);
  }
  return stream;
}

const inflight = new Map<string, Promise<PlaybackStream>>();

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function resolveStream(videoId: string, signal?: AbortSignal): Promise<PlaybackStream> {
  const cached = cache.get(videoId);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.stream;
    cache.delete(videoId);
  }

  const running = inflight.get(videoId);
  if (running) return raceWithSignal(running, signal);

  const task = (async () => {
    const problems: string[] = [];

    for (const profile of orderProfiles(PLAYBACK_PROFILES)) {
      if (isCoolingDown(profile)) {
        problems.push(`${profile.name}: cooling down`);
        continue;
      }
      try {
        const stream = await resolveWithProfile(videoId, profile);
        noteSuccess(profile);
        remember(videoId, stream);
        return stream;
      } catch (error) {
        noteFailure(profile);
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }

    throw new Error(`resolve failed (${problems.join("; ")})`);
  })().finally(() => inflight.delete(videoId));

  inflight.set(videoId, task);
  return raceWithSignal(task, signal);
}

export async function fetchVideoMeta(videoId: string, signal?: AbortSignal): Promise<VideoMeta | null> {
  const effectiveSignal = signal ?? AbortSignal.timeout(4_000);
  const order = orderProfiles(PLAYBACK_PROFILES);
  for (const profile of order) {
    try {
      let response = await fetchPlayer(videoId, profile, effectiveSignal);
      if (requiresBotCheck(response)) {
        resetVisitorData();
        response = await fetchPlayer(videoId, profile, effectiveSignal);
      }
      const meta = metaFromPlayerResponse(response);
      if (meta) return meta;
    } catch {
      /* tenta o próximo perfil */
    }
  }
  return null;
}
