import type { FastifyInstance } from "fastify";
import type { LyricsCandidate, LyricsStreamEvent } from "@offy/contracts";
import { runLyricsChain } from "@offy/core";
import { sql } from "../db.js";
import { ApiError, int, requireUserId, sendError, str } from "../http.js";
import { checkRateLimit } from "../rateLimit.js";
import { rowToTrack } from "../tracks.js";

interface CachePayload {
  best: LyricsCandidate;
  found: LyricsCandidate[];
}

const CACHE_TTL_DAYS = 7;

async function trackHint(trackId: string): Promise<{ title: string; artist: string; durationMs?: number } | null> {
  const rows = await sql`select * from tracks where id = ${trackId} limit 1`;
  if (!rows[0]) return null;
  const track = rowToTrack(rows[0]);
  return {
    title: track.title,
    artist: track.artists[0]?.name ?? "Unknown Artist",
    durationMs: track.durationMs,
  };
}

async function readCache(trackId: string): Promise<CachePayload | null> {
  const rows = await sql`
    select payload from lyrics_cache
    where track_id = ${trackId}
      and checked_at > now() - ${`${CACHE_TTL_DAYS} days`}::interval
    limit 1
  `;
  if (!rows[0]) return null;
  const payload = rows[0].payload as CachePayload;
  return payload?.best ? payload : null;
}

async function writeCache(trackId: string, payload: CachePayload): Promise<void> {
  await sql`
    insert into lyrics_cache (track_id, provider, sync_level, payload)
    values (${trackId}, ${payload.best.provider}, ${payload.best.syncLevel}, ${sql.json(payload as any)})
    on conflict (track_id) do update set
      provider = excluded.provider,
      sync_level = excluded.sync_level,
      payload = excluded.payload,
      checked_at = now()
  `;
}

export async function registerLyricsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/v1/me/lyrics/search", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`lyrics:${userId}`, 60);
      const query = request.query as Record<string, unknown>;
      const title = str(query.title).trim();
      if (!title) throw new ApiError(400, "TITLE_REQUIRED", "TITLE_REQUIRED");

      const { best } = await runLyricsChain(
        {
          title,
          artist: str(query.artist).trim() || "Unknown Artist",
          durationMs: query.durationMs ? int(query.durationMs, 0) : undefined,
          videoId: str(query.videoId).trim() || undefined,
        },
        { signal: AbortSignal.timeout(15_000) },
      );

      if (!best) return reply.send(null);
      return reply.send({ provider: best.provider, cached: false, candidate: best });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/tracks/:id/lyrics", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`lyrics:${userId}`, 60);
      const { id: trackId } = request.params as { id: string };
      const query = request.query as Record<string, unknown>;

      const hint = await trackHint(trackId);
      const queryTitle = str(query.title).trim();
      const queryArtist = str(query.artist).trim();
      const title = hint?.title || queryTitle;
      const artist = hint?.artist || queryArtist || "Unknown Artist";
      const durationMs = hint?.durationMs ?? (query.durationMs ? int(query.durationMs, 0) : undefined);
      const canCacheGlobally = Boolean(hint?.title);
      if (!title) throw new ApiError(404, "TRACK_NOT_FOUND", "TRACK_NOT_FOUND");

      const cached = await readCache(trackId);
      const wantsStream = (request.headers.accept ?? "").includes("text/event-stream");
      if (cached && !wantsStream) {
        return reply.send({ provider: cached.best.provider, cached: true, candidate: cached.best });
      }

      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) reply.raw.setHeader(name, String(value));
      }
      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });

      const abortController = new AbortController();
      request.raw.once("close", () => abortController.abort());

      const emit = (event: LyricsStreamEvent) => {
        if (reply.raw.writableEnded || reply.raw.destroyed) return;
        try {
          reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
        } catch {
          // ignore write errors on closed socket
        }
      };

      emit({
        type: "metadata",
        track: {
          id: trackId,
          title,
          artists: [{ id: "unknown", name: artist }],
          durationMs: durationMs ?? 0,
        },
      });

      const found: LyricsCandidate[] = cached ? [...(cached.found ?? [])] : [];

      const result = cached ? { best: cached.best, missed: [] } : await runLyricsChain(
        { title, artist, durationMs, videoId: trackId },
        {
          signal: AbortSignal.any([AbortSignal.timeout(20_000), abortController.signal]),
          onFound: (candidate) => {
            found.push(candidate);
          },
        },
      );

      const best = result.best;
      if (cached && best && !found.some((candidate) => candidate.provider === best.provider)) found.push(best);

      for (const candidate of found) {
        emit({
          type: "provider",
          provider: candidate.provider,
          status: "found",
          syncLevel: candidate.syncLevel,
          candidate,
        });
      }

      for (const key of result.missed) {
        if (found.some((candidate) => candidate.provider === key)) continue;
        emit({ type: "provider", provider: key, status: "not_found" });
      }

      if (best) {
        emit({
          type: "done",
          cached: Boolean(cached),
          best: { provider: best.provider, quality: best.quality.total, syncLevel: best.syncLevel },
        });
      } else {
        emit({ type: "done", cached: false, status: "not_found" });
      }

      reply.raw.end();

      if (!cached && best && canCacheGlobally) {
        await writeCache(trackId, { best, found }).catch(() => undefined);
      }
      return reply;
    } catch (error) {
      if (reply.raw.headersSent) {
        reply.raw.end();
        return reply;
      }
      return sendError(reply, error);
    }
  });

  app.put("/v1/me/lyrics/reports/:id", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`lyrics-report:${userId}`, 10, 10 * 60_000);
      const { id: trackId } = request.params as { id: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      const title = str(body.title).trim().slice(0, 300) || "Faixa desconhecida";
      const artist = str(body.artist).trim().slice(0, 300) || "Artista desconhecido";
      const REASON_LABELS: Record<string, string> = {
        wrong_song: "Música errada",
        wrong_words: "Palavras erradas",
        wrong_text: "Palavras erradas",
        out_of_sync: "Fora de sincronia",
        timing: "Fora de sincronia",
        missing: "Letra ausente",
      };
      const rawReasons = Array.isArray(body.reasons)
        ? body.reasons.map((r) => str(r).trim()).filter(Boolean)
        : [str(body.reason).trim()].filter(Boolean);
      const reason =
        rawReasons.length > 0
          ? rawReasons.map((r) => REASON_LABELS[r] ?? r).join(", ").slice(0, 200)
          : "Não especificado";
      const note = str(body.note ?? body.comment ?? body.details).trim().slice(0, 1000);
      const provider = str(body.provider).trim().slice(0, 80) || "desconhecido";
      const durationMs = typeof body.durationMs === "number" && Number.isFinite(body.durationMs)
        ? Math.round(body.durationMs)
        : null;

      const [user] = await sql`select username, display_name from users where id = ${userId} limit 1`;
      const reporter = user?.username
        ? `${user.display_name ?? user.username} (@${user.username})`
        : userId;

      const webhookUrl = process.env.LYRICS_REPORT_WEBHOOK_URL?.trim();
      if (!webhookUrl) {
        request.log.warn("LYRICS_REPORT_WEBHOOK_URL not configured");
        return reply.status(204).send();
      }

      const fields = [
        { name: "Música", value: `${title} — ${artist}`, inline: false },
        { name: "Track ID", value: `\`${trackId}\``, inline: true },
        { name: "Motivo", value: reason, inline: true },
        { name: "Provedor", value: provider, inline: true },
        ...(durationMs ? [{ name: "Duração", value: `${Math.round(durationMs / 1000)}s`, inline: true }] : []),
        { name: "Reportado por", value: reporter, inline: true },
        ...(note ? [{ name: "Detalhes", value: note, inline: false }] : []),
      ];

      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({
          username: "OFFY • Report de Letra",
          embeds: [
            {
              title: "Problema reportado em letra",
              color: 0xff4d4f,
              fields,
              timestamp: new Date().toISOString(),
            },
          ],
        }),
      });

      if (!res.ok) {
        request.log.error({ status: res.status }, "discord lyrics report webhook failed");
      }

      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  });
}

