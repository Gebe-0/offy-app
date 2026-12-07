import type postgres from "postgres";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiTrack, Track, UserPlaylist, UserPlaylistItem } from "@offy/contracts";
import { sql } from "../db.js";
import { ApiError, int, iso, requireUserId, sendError } from "../http.js";
import { ensureTrack, ensureTracks, healTrackRows, rowToTrack } from "../tracks.js";

function playlistJson(row: any): UserPlaylist {
  const covers = Array.isArray(row.cover_urls) ? (row.cover_urls as string[]).filter(Boolean) : [];
  const owner = row.owner_id
    ? {
        id: String(row.owner_id),
        username: row.owner_username ?? null,
        displayName: row.owner_display_name ?? null,
        avatarUrl: row.owner_avatar_url ?? null,
      }
    : undefined;
  const metadata = { author: owner ?? null, sourcePlaylistId: row.source_playlist_id ?? null,
    durationMs: Number(row.duration_ms ?? 0) };
  return {
    ...metadata,
    id: String(row.id),
    title: String(row.title),
    description: row.description ?? "",
    isPublic: Boolean(row.is_public),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    revision: Number(row.revision ?? 1),
    trackCount: Number(row.track_count ?? 0),
    coverUrls: covers,
    ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}),
    ...(owner ? { owner } : {}),
  };
}

function itemJson(row: any): UserPlaylistItem {
  const track: ApiTrack = { ...rowToTrack(row), viewer: { liked: Boolean(row.liked) } };
  return {
    id: String(row.item_id),
    track,
    position: Number(row.position ?? 0),
    addedAt: iso(row.added_at),
  };
}

const MAX_ITEMS = 5000;
type Query = typeof sql | postgres.TransactionSql;

async function lockOwned(tx: postgres.TransactionSql, id: string, userId: string) {
  const [row] = await tx`select revision from playlists
    where id::text = ${id} and owner_id = ${userId} for update`;
  if (!row) throw new ApiError(404, "PLAYLIST_NOT_FOUND", "PLAYLIST_NOT_FOUND");
  return row;
}

async function loadOwned(id: string, userId: string, db: Query = sql, allowPublic = false): Promise<any> {
  const rows = await db`
    select p.*, u.username as owner_username, u.display_name as owner_display_name, u.avatar_url as owner_avatar_url,
           (select count(*) from playlist_items i where i.playlist_id = p.id) as track_count,
           (select coalesce(sum(t.duration_ms), 0) from playlist_items i join tracks t on t.id = i.track_id where i.playlist_id = p.id) as duration_ms,
           (select coalesce(extract(epoch from max(t.refreshed_at))::bigint, 0)
              from playlist_items i join tracks t on t.id = i.track_id
              where i.playlist_id = p.id) as tracks_epoch,
           exists(
              select 1 from playlist_items i join tracks t on t.id = i.track_id
              where i.playlist_id = p.id
                and (
                  t.title = t.id
                  or btrim(t.title) = ''
                  or jsonb_typeof(t.artists) <> 'array'
                  or jsonb_array_length(t.artists) = 0
                  or not exists (
                    select 1 from jsonb_array_elements(t.artists) a
                    where nullif(btrim(a->>'name'), '') is not null
                      and lower(btrim(a->>'name')) not in ('unknown artist', 'unknown', 'artista desconhecido')
                  )
                )
           ) as has_stub_tracks,
           (select coalesce(jsonb_agg(t.cover->>'url'), '[]'::jsonb)
              from (select t2.cover from playlist_items i2
                    join tracks t2 on t2.id = i2.track_id
                    where i2.playlist_id = p.id and t2.cover is not null
                    order by i2.position limit 4) t) as cover_urls
    from playlists p join users u on u.id = p.owner_id
    where p.id::text = ${id} and (p.owner_id = ${userId} or (${allowPublic} and p.is_public))
    limit 1
  `;
  if (!rows[0]) throw new ApiError(404, "PLAYLIST_NOT_FOUND", "PLAYLIST_NOT_FOUND");
  return rows[0];
}

async function loadItems(
  playlistId: string,
  userId: string,
  limit?: number,
  db: Query = sql,
  heal = false,
): Promise<{ items: UserPlaylistItem[]; healedCount: number }> {
  const limiter = limit && limit > 0 ? Math.min(limit, MAX_ITEMS) : MAX_ITEMS;
  const rows = await db`
    select i.id as item_id, i.position, i.added_at, t.*,
      exists(select 1 from likes l where l.user_id = ${userId} and l.track_id = t.id) as liked
    from playlist_items i join tracks t on t.id = i.track_id
    where i.playlist_id = ${playlistId}
    order by i.position asc, i.id
    limit ${limiter}
  `;
  if (!heal) {
    return { items: rows.map(itemJson), healedCount: 0 };
  }
  const { rows: healedRows, healedCount } = await healTrackRows(sql, rows as any[]);
  return { items: healedRows.map(itemJson), healedCount };
}

function trackFrom(body: unknown): Track | null {
  const record = (body ?? {}) as Record<string, unknown>;
  const candidate = (record.track ?? record.trackSnapshot ?? record.snapshot) as Track | undefined;
  if (!candidate || typeof (candidate as any).id !== "string" || typeof (candidate as any).title !== "string") {
    return null;
  }
  return candidate;
}

export async function registerPlaylistRoutes(app: FastifyInstance): Promise<void> {
  app.get("/v1/playlists", async (request, reply) => {
    try {
      const query = request.query as Record<string, unknown>;
      const q = String(query.q ?? "").trim().slice(0, 200);
      const limit = Math.min(50, Math.max(1, int(query.limit, 20)));
      if (!q) return reply.send({ items: [] });
      const rows = await sql`select p.*, u.username as owner_username,
        u.display_name as owner_display_name, u.avatar_url as owner_avatar_url, summary.*
        from playlists p join users u on u.id = p.owner_id
        cross join lateral (select count(*) as track_count, coalesce(sum(t.duration_ms), 0) as duration_ms,
          coalesce((array_agg(t.cover->>'url' order by i.position) filter (where t.cover->>'url' is not null))[1:4],
            array[]::text[]) as cover_urls
          from playlist_items i join tracks t on t.id = i.track_id where i.playlist_id = p.id) summary
        where p.is_public and strpos(lower(p.title), lower(${q})) > 0
        order by p.updated_at desc, p.id limit ${limit}`;
      return reply.send({ items: rows.map((row) => ({ playlist: playlistJson(row),
        owner: { username: row.owner_username, displayName: row.owner_display_name, avatarUrl: row.owner_avatar_url } })) });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.put("/v1/playlists/:id/visibility", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { id } = request.params as { id: string };
      const { public: isPublic } = (request.body ?? {}) as Record<string, unknown>;
      if (typeof isPublic !== "boolean") throw new ApiError(400, "INVALID_VISIBILITY", "INVALID_VISIBILITY");
      return reply.send(await sql.begin(async (tx) => {
        await lockOwned(tx, id, userId);
        await tx`update playlists set is_public = ${isPublic}, revision = revision + 1, updated_at = now()
          where id = ${id} and is_public is distinct from ${isPublic}`;
        return playlistJson(await loadOwned(id, userId, tx));
      }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/playlists/:id/copies", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { id } = request.params as { id: string };
      const playlist = await sql.begin(async (tx) => {
        const [source] = await tx`select * from playlists where id::text = ${id}
          and (owner_id = ${userId} or is_public) for update`;
        if (!source) throw new ApiError(404, "PLAYLIST_NOT_FOUND", "PLAYLIST_NOT_FOUND");
        const [copy] = await tx`insert into playlists (owner_id, title, description, source_playlist_id)
          values (${userId}, ${source.title}, ${source.description}, ${id}) returning id`;
        await tx`insert into playlist_items (playlist_id, track_id, position)
          select ${copy.id}, track_id, position from playlist_items where playlist_id = ${id}
          order by position, id limit ${MAX_ITEMS}`;
        return playlistJson(await loadOwned(String(copy.id), userId, tx));
      });
      return reply.status(201).send(playlist);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/me/playlists", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const rows = await sql`
        select p.*, u.username as owner_username, u.display_name as owner_display_name, u.avatar_url as owner_avatar_url,
               (select count(*) from playlist_items i where i.playlist_id = p.id) as track_count,
           (select coalesce(sum(t.duration_ms), 0) from playlist_items i join tracks t on t.id = i.track_id where i.playlist_id = p.id) as duration_ms,
               (select coalesce(jsonb_agg(t.cover->>'url'), '[]'::jsonb)
                  from (select t2.cover from playlist_items i2
                        join tracks t2 on t2.id = i2.track_id
                        where i2.playlist_id = p.id and t2.cover is not null
                        order by i2.position limit 4) t) as cover_urls
        from playlists p join users u on u.id = p.owner_id
        where p.owner_id = ${userId}
        order by p.created_at desc
      `;
      return reply.send({ items: rows.map(playlistJson) });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/me/playlists", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const body = (request.body ?? {}) as { title?: unknown; description?: unknown; isPublic?: unknown };
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title) throw new ApiError(400, "TITLE_REQUIRED", "TITLE_REQUIRED");
      const rows = await sql`
        insert into playlists (owner_id, title, description, is_public)
        values (${userId}, ${title.slice(0, 200)}, ${typeof body.description === "string" ? body.description.slice(0, 1000) : ""}, ${Boolean(body.isPublic)})
        returning *
      `;
      return reply.status(201).send(playlistJson({ ...rows[0], track_count: 0 }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  for (const path of ["/v1/me/playlists/:id", "/v1/playlists/:id"]) app.get(path, async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { id } = request.params as { id: string };
      const query = request.query as Record<string, unknown>;
      const limit = query.limit
        ? int(query.limit, 100)
        : (query.compact === "true" ? 100 : undefined);
      const playlist = await loadOwned(id, userId, sql, path === "/v1/playlists/:id");
      const limitTag = limit ? `l${limit}` : "all";
      const initialEtag = `"${playlist.id}-${playlist.revision}-${playlist.tracks_epoch ?? 0}-${limitTag}"`;

      if (!playlist.has_stub_tracks && request.headers["if-none-match"] === initialEtag) {
        return reply.status(304).send();
      }

      const { items, healedCount } = await loadItems(id, userId, limit, sql, true);
      const finalPlaylist =
        healedCount > 0 ? await loadOwned(id, userId, sql, path === "/v1/playlists/:id") : playlist;
      const finalEtag = `"${finalPlaylist.id}-${finalPlaylist.revision}-${finalPlaylist.tracks_epoch ?? 0}-${limitTag}"`;
      const durationMs = Number(finalPlaylist.duration_ms);

      reply.header("etag", finalEtag);
      return reply.send({
        playlist: playlistJson(finalPlaylist),
        owner: { username: finalPlaylist.owner_username, displayName: finalPlaylist.owner_display_name, avatarUrl: finalPlaylist.owner_avatar_url },
        nextCursor: null,
        items,
        trackCount: Number(finalPlaylist.track_count ?? items.length),
        durationMs,
        partial: Number(finalPlaylist.track_count ?? 0) > items.length,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  for (const path of ["/v1/me/playlists/:id", "/v1/playlists/:id"]) app.patch(path, async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { title?: unknown; description?: unknown; isPublic?: unknown };
      const nextTitle = typeof body.title === "string" ? body.title.trim().slice(0, 200) : null;
      if (typeof body.title === "string" && !nextTitle) {
        throw new ApiError(400, "TITLE_REQUIRED", "TITLE_REQUIRED");
      }
      return reply.send(await sql.begin(async (tx) => {
        await lockOwned(tx, id, userId);
        await tx`
        update playlists set
          title = coalesce(${nextTitle}, title),
          description = coalesce(${typeof body.description === "string" ? body.description.slice(0, 1000) : null}, description),
          is_public = coalesce(${typeof body.isPublic === "boolean" ? body.isPublic : null}, is_public),
          revision = revision + 1,
          updated_at = now()
        where id = ${id}
        `;
        return playlistJson(await loadOwned(id, userId, tx));
      }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  for (const path of ["/v1/me/playlists/:id", "/v1/playlists/:id"]) app.delete(path, async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { id } = request.params as { id: string };
      const deleted = await sql`delete from playlists where id::text = ${id} and owner_id = ${userId}`;
      if (!deleted.count) throw new ApiError(404, "PLAYLIST_NOT_FOUND", "PLAYLIST_NOT_FOUND");
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/me/playlists/:id/tracks/:trackId", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { id, trackId } = request.params as { id: string; trackId: string };
      await loadOwned(id, userId);

      const track = trackFrom(request.body);
      await ensureTrack(sql, trackId, track);

      const item = await sql.begin(async (tx) => {
        await lockOwned(tx, id, userId);
        const [stats] = await tx`
          select count(*)::int as total, coalesce(max(position) + 1, 0)::int as next_pos
          from playlist_items where playlist_id = ${id}
        `;
        if (Number(stats?.total ?? 0) >= MAX_ITEMS) {
          throw new ApiError(400, "PLAYLIST_FULL", "PLAYLIST_FULL");
        }
        const inserted = await tx`
          insert into playlist_items (playlist_id, track_id, position)
          values (${id}, ${trackId}, ${Number(stats?.next_pos ?? 0)})
          returning id, position, added_at
        `;
        await tx`update playlists set revision = revision + 1, updated_at = now() where id = ${id}`;

        const rows = await tx`select * from tracks where id = ${trackId} limit 1`;
        return itemJson({
            ...rows[0],
            item_id: inserted[0].id,
            position: inserted[0].position,
            added_at: inserted[0].added_at,
          });
      });
      return reply.status(201).send(item);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  const addPlaylistTracksHandler = async (request: FastifyRequest, reply: FastifyReply, legacy: boolean) => {
    try {
      const userId = requireUserId(request);
      const { id } = request.params as { id: string };
      await loadOwned(id, userId);
      const body = (request.body ?? {}) as { tracks?: unknown; trackId?: unknown };
      const incoming: unknown[] = Array.isArray(body.tracks) ? body.tracks
        : typeof body.trackId === "string" ? [body] : [];
      if (!incoming.length) throw new ApiError(400, "NO_TRACKS", "NO_TRACKS");
      let rejected = 0;
      const candidateInputs: Array<{ id: string; snapshot: Track | null }> = [];
      for (const input of incoming.slice(0, 2000)) {
        const record = (input ?? {}) as Record<string, unknown>;
        const rawTrackId = typeof record.trackId === "string" ? record.trackId : record.id;
        if (typeof rawTrackId !== "string" || !rawTrackId.trim() || rawTrackId.trim().length > 128) {
          rejected++;
          continue;
        }
        const trackId = rawTrackId.trim();
        const snapshot = trackFrom(record) ?? trackFrom({ track: record });
        if (snapshot && snapshot.id !== trackId) {
          rejected++;
          continue;
        }
        candidateInputs.push({ id: trackId, snapshot });
      }
      const ensured = await ensureTracks(sql, candidateInputs);
      rejected += ensured.rejectedIds.length;
      const tracks = candidateInputs
        .map((c) => c.id)
        .filter((trackId) => ensured.resolvedIds.has(trackId));
      const result = await sql.begin(async (tx) => {
        await lockOwned(tx, id, userId);
        const existing = await tx`select track_id, position from playlist_items where playlist_id = ${id}
          order by position desc`;
        const known = new Set(existing.map((row) => String(row.track_id)));
        const toInsertTrackIds: string[] = [];
        const toInsertPositions: number[] = [];
        let position = existing.length ? Number(existing[0].position) + 1 : 0;
        let duplicates = 0;
        let overLimit = Math.max(0, incoming.length - 2000);
        for (const trackId of tracks) {
          if (!legacy && known.has(trackId)) { duplicates++; continue; }
          if (existing.length + toInsertTrackIds.length >= MAX_ITEMS) { overLimit++; continue; }
          toInsertTrackIds.push(trackId);
          toInsertPositions.push(position++);
          known.add(trackId);
        }
        const created = new Set<string>();
        if (toInsertTrackIds.length > 0) {
          const insertedRows = await tx`
            insert into playlist_items (playlist_id, track_id, position)
            select ${id}, t_id, pos
            from unnest(
              ${tx.array(toInsertTrackIds, 25)}::text[],
              ${tx.array(toInsertPositions, 23)}::int4[]
            ) as v(t_id, pos)
            returning id
          `;
          for (const row of insertedRows) created.add(String(row.id));
        }
        if (created.size) await tx`update playlists set revision = revision + 1, updated_at = now() where id = ${id}`;
        if (legacy) {
          const { items } = created.size ? await loadItems(id, userId, undefined, tx, false) : { items: [] };
          return { items: items.filter((item) => created.has(item.id)), added: created.size, rejected };
        }
        return { playlist: playlistJson(await loadOwned(id, userId, tx)),
          added: created.size, duplicates, overLimit, rejected };
      });
      return reply.send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  };

  app.post("/v1/me/playlists/:id/tracks", (request, reply) => addPlaylistTracksHandler(request, reply, true));
  app.post("/v1/playlists/:id/items", (request, reply) => addPlaylistTracksHandler(request, reply, false));

  for (const path of ["/v1/me/playlists/:id/items/:itemId", "/v1/playlists/:id/items/:itemId"]) app.delete(path, async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { id, itemId } = request.params as { id: string; itemId: string };
      await sql.begin(async (tx) => {
        await lockOwned(tx, id, userId);
        const removed = await tx`delete from playlist_items where id::text = ${itemId} and playlist_id = ${id}`;
        if (removed.count) await tx`update playlists set revision = revision + 1, updated_at = now() where id = ${id}`;
      });
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  });

  for (const path of ["/v1/me/playlists/:id/items/:itemId/move", "/v1/playlists/:id/items/:itemId/move"]) app.post(path, async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { id, itemId } = request.params as { id: string; itemId: string };
      return reply.send(await sql.begin(async (tx) => {
        const locked = await lockOwned(tx, id, userId);

        const body = (request.body ?? {}) as { beforeItemId?: unknown; revision?: unknown };
        if (body.revision !== undefined && body.revision !== locked.revision) {
          throw new ApiError(409, "REVISION_CONFLICT", "REVISION_CONFLICT");
        }
        const beforeItemId = typeof body.beforeItemId === "string" ? body.beforeItemId : null;

        const rows = await tx`
          select id, position from playlist_items where playlist_id = ${id} order by position asc, id
        `;
        const order = rows.map((row: any) => String(row.id));
        const from = order.indexOf(itemId);
        if (from === -1) throw new ApiError(404, "ITEM_NOT_FOUND", "ITEM_NOT_FOUND");

        order.splice(from, 1);
        const target = beforeItemId ? order.indexOf(beforeItemId) : order.length;
        order.splice(target === -1 ? order.length : target, 0, itemId);

        if (order.length > 0) {
          await tx`
            update playlist_items p
            set position = (v.ord - 1)::int
            from unnest(${tx.array(order, 2950)}::uuid[]) with ordinality as v(item_id, ord)
            where p.id = v.item_id and p.playlist_id = ${id}
          `;
        }
        await tx`update playlists set revision = revision + 1, updated_at = now() where id = ${id}`;

        const playlist = await loadOwned(id, userId, tx);
        const { items } = await loadItems(id, userId, undefined, tx, false);
        return path.startsWith("/v1/me/") ? { playlist: playlistJson(playlist), items } : playlistJson(playlist);
      }));
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
