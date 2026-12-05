import type { FastifyInstance } from "fastify";
import type { Track } from "@offy/contracts";
import { sql } from "../db.js";
import { ApiError, decodeCursor, encodeCursor, int, iso, requireUserId, sendError } from "../http.js";
import { ensureTrack, healTrackRows, rowToTrack } from "../tracks.js";

const COLLECTION_TYPES = new Set(["albums", "artists", "playlists"]);

function snapshotOf(body: unknown): Track | null {
  const record = (body ?? {}) as Record<string, unknown>;
  const candidate = (record.track ?? record.trackSnapshot ?? record.snapshot) as Track | undefined;
  if (!candidate || typeof candidate !== "object") return null;
  const id = typeof (candidate as any).id === "string" ? (candidate as any).id : "";
  const title = typeof (candidate as any).title === "string" ? (candidate as any).title : "";
  if (!id || !title) return null;
  return candidate;
}

export async function registerLibraryRoutes(app: FastifyInstance): Promise<void> {
  const getLikedTracksHandler = async (request: any, reply: any) => {
    try {
      const userId = requireUserId(request);
      const query = request.query as Record<string, unknown>;
      const limit = Math.min(500, Math.max(1, int(query.limit, 100)));
      const cursor = decodeCursor(query.cursor);

      const rows = cursor
        ? await sql`
            select t.*, l.liked_at from likes l
            join tracks t on t.id = l.track_id
            where l.user_id = ${userId}
              and (l.liked_at, l.track_id) < (${cursor.at}::timestamptz, ${cursor.id})
            order by l.liked_at desc, l.track_id desc
            limit ${limit + 1}
          `
        : await sql`
            select t.*, l.liked_at from likes l
            join tracks t on t.id = l.track_id
            where l.user_id = ${userId}
            order by l.liked_at desc, l.track_id desc
            limit ${limit + 1}
          `;

      const { rows: page } = await healTrackRows(sql, rows.slice(0, limit) as any[]);
      const last = page[page.length - 1] as any;
      return reply.send({
        items: page.map((row: any) => ({
          track: { ...rowToTrack(row), viewer: { liked: true } },
          likedAt: iso(row.liked_at),
        })),
        nextCursor: rows.length > limit && last ? encodeCursor(iso(last.liked_at), String(last.id)) : null,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  };

  const likeTrackHandler = async (request: any, reply: any) => {
    try {
      const userId = requireUserId(request);
      const params = request.params as { id?: string; trackId?: string };
      const id = (params.id ?? params.trackId ?? "").trim();
      if (!id) throw new ApiError(400, "TRACK_REQUIRED", "TRACK_REQUIRED");
      const track = snapshotOf(request.body);
      await ensureTrack(sql, id, track);
      await sql`
        insert into likes (user_id, track_id) values (${userId}, ${id})
        on conflict (user_id, track_id) do nothing
      `;
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  };

  const unlikeTrackHandler = async (request: any, reply: any) => {
    try {
      const userId = requireUserId(request);
      const params = request.params as { id?: string; trackId?: string };
      const id = params.id ?? params.trackId ?? "";
      await sql`delete from likes where user_id = ${userId} and track_id = ${id}`;
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  };

  app.get("/v1/me/library/tracks", getLikedTracksHandler);
  app.get("/v1/me/likes", getLikedTracksHandler);

  app.put("/v1/me/library/tracks/:id", likeTrackHandler);
  app.put("/v1/me/likes/:trackId", likeTrackHandler);

  app.delete("/v1/me/library/tracks/:id", unlikeTrackHandler);
  app.delete("/v1/me/likes/:trackId", unlikeTrackHandler);

  app.get("/v1/me/hidden", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const rows = await sql`select id, kind, track_id, snapshot, created_at from hidden_recommendations where user_id = ${userId} order by created_at desc`;
      return reply.send({ items: rows.map((r: any) => ({ id: String(r.id), kind: r.kind, track: r.snapshot, createdAt: iso(r.created_at) })) });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/me/hidden", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const body = (request.body ?? {}) as { kind?: unknown; trackId?: unknown; waveBatchId?: unknown; track?: unknown };
      const kind = body.kind === "artist" ? "artist" : body.kind === "track" ? "track" : null;
      const trackId = typeof body.trackId === "string" ? body.trackId.trim().slice(0, 128) : "";
      const snapshot = snapshotOf({ track: body.track });
      if (!kind || !trackId || !snapshot) throw new ApiError(400, "INVALID_HIDDEN_ITEM", "INVALID_HIDDEN_ITEM");
      await ensureTrack(sql, trackId, snapshot);
      const [row] = await sql`insert into hidden_recommendations(user_id, kind, track_id, wave_batch_id, snapshot) values (${userId}, ${kind}, ${trackId}, ${typeof body.waveBatchId === "string" ? body.waveBatchId.slice(0, 128) : null}, ${sql.json(snapshot as any)}) on conflict(user_id, track_id) do update set kind = excluded.kind, wave_batch_id = excluded.wave_batch_id, snapshot = excluded.snapshot returning id, kind, snapshot, created_at`;
      return reply.send({ id: String(row.id), kind: row.kind, track: row.snapshot, createdAt: iso(row.created_at) });
    } catch (error) { return sendError(reply, error); }
  });

  app.delete("/v1/me/hidden/:hiddenId", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { hiddenId } = request.params as { hiddenId: string };
      await sql`delete from hidden_recommendations where id::text = ${hiddenId} and user_id = ${userId}`;
      return reply.status(204).send();
    } catch (error) { return sendError(reply, error); }
  });

  const getSavedHandler = async (request: any, reply: any) => {
    try {
      const userId = requireUserId(request);
      const { type } = request.params as { type: string };
      if (!COLLECTION_TYPES.has(type)) throw new ApiError(404, "UNKNOWN_COLLECTION", "UNKNOWN_COLLECTION");
      const rows = await sql`
        select item_id, snapshot, saved_at from collections
        where user_id = ${userId} and kind = ${type}
        order by saved_at desc
      `;
      const singularKind =
        type === "albums" ? "album" : type === "artists" ? "artist" : "playlist";
      return reply.send({
        items: rows.map((row: any) => {
          const snap = (row.snapshot ?? {}) as Record<string, unknown>;
          const entity = {
            ...snap,
            id: String(row.item_id),
            name: (snap.name ?? snap.title ?? String(row.item_id)) as string,
            title: (snap.title ?? snap.name ?? String(row.item_id)) as string,
          };
          return {
            savedAt: iso(row.saved_at),
            [singularKind]: entity,
            ...entity,
            snapshot: entity,
          };
        }),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  };

  const putSavedHandler = async (request: any, reply: any) => {
    try {
      const userId = requireUserId(request);
      const { type, id } = request.params as { type: string; id: string };
      if (!COLLECTION_TYPES.has(type)) throw new ApiError(404, "UNKNOWN_COLLECTION", "UNKNOWN_COLLECTION");
      const record = (request.body ?? {}) as Record<string, unknown>;
      const snapshot = (record.snapshot ?? record) as Record<string, unknown>;
      if (JSON.stringify(snapshot).length > 16 * 1024) {
        throw new ApiError(400, "SNAPSHOT_TOO_LARGE", "SNAPSHOT_TOO_LARGE");
      }
      await sql`
        insert into collections (user_id, kind, item_id, snapshot)
        values (${userId}, ${type}, ${id}, ${sql.json(snapshot as any)})
        on conflict (user_id, kind, item_id) do update set snapshot = excluded.snapshot
      `;
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  };

  const deleteSavedHandler = async (request: any, reply: any) => {
    try {
      const userId = requireUserId(request);
      const { type, id } = request.params as { type: string; id: string };
      if (!COLLECTION_TYPES.has(type)) throw new ApiError(404, "UNKNOWN_COLLECTION", "UNKNOWN_COLLECTION");
      await sql`delete from collections where user_id = ${userId} and kind = ${type} and item_id = ${id}`;
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  };

  app.get("/v1/me/library/:type", getSavedHandler);
  app.get("/v1/me/saved/:type", getSavedHandler);

  app.put("/v1/me/library/:type/:id", putSavedHandler);
  app.put("/v1/me/saved/:type/:id", putSavedHandler);

  app.delete("/v1/me/library/:type/:id", deleteSavedHandler);
  app.delete("/v1/me/saved/:type/:id", deleteSavedHandler);
}
