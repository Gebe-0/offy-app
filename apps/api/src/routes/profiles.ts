import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { sql } from "../db.js";
import { env } from "../env.js";
import { ApiError, int, iso, requireUserId, sendError } from "../http.js";
import { checkRateLimit } from "../rateLimit.js";
import { rowToTrack } from "../tracks.js";

const ALLOWED_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_AVATAR_BYTES = 8 * 1024 * 1024;
const PENDING_UPLOAD_TTL_MS = 5 * 60_000;
const MAX_PENDING_UPLOADS_GLOBAL = 50;
const MAX_PENDING_UPLOADS_PER_USER = 2;

function hasValidImageMagicBytes(buf: Buffer, contentType: string): boolean {
  if (buf.length < 12) return false;
  if (contentType === "image/png") {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (contentType === "image/jpeg") {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (contentType === "image/webp") {
    return (
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

interface PendingMediaUpload {
  userId: string;
  kind: "avatar";
  contentType: string;
  sizeBytes: number;
  createdAt: number;
  buffer: Buffer | null;
}

const pendingMediaUploads = new Map<string, PendingMediaUpload>();

function prunePendingUploads() {
  const now = Date.now();
  for (const [id, item] of pendingMediaUploads.entries()) {
    if (now - item.createdAt > PENDING_UPLOAD_TTL_MS) {
      pendingMediaUploads.delete(id);
    }
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function optionalUserId(request: any): string | null {
  try {
    return requireUserId(request);
  } catch {
    return null;
  }
}

function buildProfileUser(row: any) {
  const dcName = row.dc_display_name ? String(row.dc_display_name) : null;
  const dcAvatar = row.dc_avatar_url ? String(row.dc_avatar_url) : null;
  const dcId = row.dc_provider_user_id ? String(row.dc_provider_user_id) : null;
  const discord = dcId
    ? {
        username: dcName || (row.discord_handle ? String(row.discord_handle) : dcId),
        displayName: dcName,
        avatarUrl: dcAvatar,
      }
    : row.discord_handle
      ? { username: String(row.discord_handle), displayName: null, avatarUrl: null }
      : null;

  return {
    id: String(row.id),
    username: row.username ?? null,
    displayName: row.display_name ?? null,
    avatarUrl: row.avatar_url ?? null,
    bio: row.bio ?? null,
    nameFont: row.profile_name_font ?? null,
    telegramHandle: row.telegram_handle ?? null,
    discord,
    badges: [],
  };
}

async function buildProfileColumns(userId: string, isOwner: boolean, showHistory: boolean, playlistIds: string[] | null) {
  const [topTrackRows, recentRows, playlistRows, albumRows, topArtistRows] = await Promise.all([
    sql`
      select t.*, count(*)::int as plays, coalesce(sum(h.played_duration_ms), 0)::bigint as listened_ms
      from playback_events h
      join tracks t on t.id = h.track_id
      where h.user_id = ${userId} and ${showHistory}
      group by t.id
      order by plays desc, max(h.created_at) desc
      limit 5
    `,
    sql`
      select t.*, h.created_at as played_at
      from playback_events h
      join tracks t on t.id = h.track_id
      where h.user_id = ${userId} and ${showHistory}
      order by h.created_at desc
      limit 5
    `,
    sql`
      select p.*, count(pi.track_id)::int as track_count,
        coalesce(sum(t.duration_ms), 0)::bigint as duration_ms,
        coalesce(
          (array_agg(t.cover->>'url' order by pi.position asc) filter (where t.cover->>'url' is not null))[1:4],
          array[]::text[]
        ) as cover_urls
      from playlists p
      left join playlist_items pi on pi.playlist_id = p.id
      left join tracks t on t.id = pi.track_id
      where p.owner_id = ${userId} and p.is_public = true
        and (${playlistIds === null} or p.id::text = any(${sql.array(playlistIds ?? [], 25)}::text[]))
      group by p.id
      order by array_position(${sql.array(playlistIds ?? [], 25)}::text[], p.id::text), p.updated_at desc, p.id
      limit ${playlistIds === null ? 6 : playlistIds.length}
    `,
    sql`
      select item_id, snapshot, saved_at
      from collections
      where user_id = ${userId} and kind = 'albums' and ${isOwner}
      order by saved_at desc
      limit 6
    `,
    sql`
      select artist->>'id' as artist_id, artist->>'name' as artist_name,
        count(*)::int as plays, (array_agg(t.cover order by h.created_at desc))[1] as cover
      from playback_events h
      join tracks t on t.id = h.track_id
      cross join lateral jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) as artist
      where h.user_id = ${userId} and ${showHistory}
        and nullif(artist->>'name', '') is not null
      group by artist->>'id', artist->>'name'
      order by plays desc, max(h.created_at) desc
      limit 5
    `,
  ]);

  const listenedMs = topTrackRows.reduce(
    (sum: number, r: any) => sum + Number(r.listened_ms ?? 0),
    0,
  );

  const topTracksModule =
    topTrackRows.length > 0
      ? {
          id: "mod-top-tracks",
          visibility: "everyone" as const,
          type: "top_tracks" as const,
          state: "ready" as const,
          data: {
            range: "all" as const,
            listenedMs,
            items: topTrackRows.map((r: any) => ({
              track: rowToTrack(r),
              plays: Number(r.plays ?? 1),
            })),
          },
        }
      : {
          id: "mod-top-tracks",
          visibility: "everyone" as const,
          type: "top_tracks" as const,
          state: "empty" as const,
        };

  const recentTracksModule =
    recentRows.length > 0
      ? {
          id: "mod-recent-tracks",
          visibility: "everyone" as const,
          type: "recent_tracks" as const,
          state: "ready" as const,
          data: {
            items: recentRows.map((r: any) => ({
              track: rowToTrack(r),
              playedAt: iso(r.played_at),
            })),
          },
        }
      : {
          id: "mod-recent-tracks",
          visibility: "everyone" as const,
          type: "recent_tracks" as const,
          state: "empty" as const,
        };

  const playlistsModule =
    playlistRows.length > 0
      ? {
          id: "mod-pinned-playlists",
          visibility: "everyone" as const,
          type: "pinned_playlists" as const,
          state: "ready" as const,
          data: {
            items: playlistRows.map((p: any) => ({
              id: String(p.id),
              title: String(p.title),
              isPublic: Boolean(p.is_public ?? true),
              coverUrls: Array.isArray(p.cover_urls) ? (p.cover_urls as string[]).filter(Boolean) : [],
              trackCount: Number(p.track_count ?? 0),
              durationMs: Number(p.duration_ms ?? 0),
            })),
          },
        }
      : null;

  const albumsModule =
    albumRows.length > 0
      ? {
          id: "mod-saved-albums",
          visibility: "everyone" as const,
          type: "saved_albums" as const,
          state: "ready" as const,
          data: {
            total: albumRows.length,
            items: albumRows.map((a: any) => ({
              id: String(a.item_id),
              album: (a.snapshot ?? { title: String(a.item_id) }) as Record<string, unknown>,
            })),
          },
        }
      : null;

  const topArtistsModule = topArtistRows.length > 0
    ? {
        id: "mod-top-artists",
        visibility: "everyone" as const,
        type: "top_artists" as const,
        state: "ready" as const,
        data: {
          range: "all" as const,
          items: topArtistRows.map((artist: any) => ({
            artist: {
              id: String(artist.artist_id ?? artist.artist_name),
              name: String(artist.artist_name),
            },
            plays: Number(artist.plays ?? 0),
            cover: artist.cover ?? null,
          })),
        },
      }
    : { id: "mod-top-artists", visibility: "everyone" as const, type: "top_artists" as const, state: "empty" as const };

  // The desktop reads the owner's player or subscribes to presence over realtime.
  const nowPlayingModule = {
    id: "mod-now-playing",
    visibility: "everyone" as const,
    type: "now_playing" as const,
    state: "ready" as const,
    data: {},
  };

  const col0: any[] = [topTracksModule, topArtistsModule];
  if (playlistsModule) col0.push(playlistsModule);

  const col1: any[] = [recentTracksModule, nowPlayingModule];
  if (albumsModule) col1.push(albumsModule);

  return [col0, col1];
}

type LayoutModule = {
  id: string;
  type: string;
  visibility: "everyone" | "friends";
  settings: Record<string, postgres.JSONValue>;
};
type Layout = { columns: LayoutModule[][]; hidden: LayoutModule[][] };
const moduleTypes = ["top_tracks", "top_artists", "recent_tracks", "pinned_playlists", "saved_albums", "now_playing"];

function defaultLayout(): Layout {
  const modules = moduleTypes.map((type): LayoutModule => ({
    id: `mod-${type.replaceAll("_", "-")}`, type, visibility: "everyone", settings: {},
  }));
  return { columns: [[modules[0], modules[3], modules[1]], [modules[2], modules[4], modules[5]]], hidden: [[], []] };
}

function parseLayout(body: Record<string, unknown>, previous: Layout): Layout {
  const existing = new Map([...previous.columns, ...previous.hidden].flat().map((entry) => [entry.type, entry]));
  const seen = new Set<string>();
  const invalid = () => new ApiError(400, "INVALID_LAYOUT", "INVALID_LAYOUT");
  if (JSON.stringify(body).length > 16_384) throw invalid();
  const readColumns = (value: unknown): LayoutModule[][] => {
    if (!Array.isArray(value) || value.length !== 2) throw invalid();
    return value.map((column) => {
      if (!Array.isArray(column)) throw invalid();
      return column.map((entry: Record<string, unknown>) => {
        const type = entry?.type;
        if (typeof type !== "string" || !moduleTypes.includes(type) || seen.has(type)) throw invalid();
        if (entry.visibility !== undefined && entry.visibility !== "everyone" && entry.visibility !== "friends") throw invalid();
        if (entry.settings !== undefined &&
            (!entry.settings || typeof entry.settings !== "object" || Array.isArray(entry.settings))) throw invalid();
        seen.add(type);
        const old = existing.get(type);
        return {
          id: old?.id ?? `mod-${type.replaceAll("_", "-")}`,
          type,
          visibility: (entry.visibility as LayoutModule["visibility"]) ?? old?.visibility ?? "everyone",
          settings: { ...old?.settings, ...entry.settings as LayoutModule["settings"] },
        };
      });
    });
  };
  const layout = { columns: readColumns(body.columns), hidden: readColumns(body.hidden) };
  for (const entry of existing.values()) {
    if (!seen.has(entry.type)) layout.hidden[0].push(entry);
  }
  return layout;
}

function readField(value: unknown, max: number, nullable = true): string | null | undefined {
  if (value === undefined || (value === null && nullable)) return value;
  if (typeof value !== "string" || value.trim().length > max || (!nullable && !value.trim())) {
    throw new ApiError(400, "INVALID_IDENTITY", "INVALID_IDENTITY");
  }
  return value.trim();
}

function friendUser(row: any) {
  return { id: String(row.id), username: row.username ?? null,
    displayName: row.display_name ?? null, avatarUrl: row.avatar_url ?? null };
}

async function readOwnProfile(db: typeof sql | postgres.TransactionSql, userId: string) {
  const [row] = await db`
    select u.*,
      dc.provider_user_id as dc_provider_user_id,
      dc.display_name as dc_display_name,
      dc.avatar_url as dc_avatar_url,
      dc.email as dc_email,
      (select count(*) from friend_requests where recipient_id = u.id and status = 'pending') as incoming
    from users u
    left join user_oauth_connections dc on dc.user_id = u.id and dc.provider = 'discord'
    where u.id = ${userId}
  `;
  if (!row) throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
  const { displayName, bio, nameFont, telegramHandle, discord, badges } = buildProfileUser(row);
  return {
    revision: Number(row.profile_revision ?? 1),
    layout: row.profile_layout ?? defaultLayout(),
    activity: { listeningHistory: Boolean(row.show_history) },
    identity: { displayName, bio, nameFont, telegramHandle, discord, badges },
    incomingFriendRequests: Number(row.incoming ?? 0),
  };
}

export async function registerProfileRoutes(app: FastifyInstance): Promise<void> {
  app.get("/v1/profile-modules", async (_request, reply) => {
    return reply.send({
      items: [
        {
          type: "top_tracks",
          defaultVisibility: "everyone",
          needsSetup: false,
          activity: "listeningHistory",
          viewerDependent: false,
          settings: [],
        },
        {
          type: "top_artists",
          defaultVisibility: "everyone",
          needsSetup: false,
          activity: "listeningHistory",
          viewerDependent: false,
          settings: ["range"],
        },
        {
          type: "recent_tracks",
          defaultVisibility: "everyone",
          needsSetup: false,
          activity: "listeningHistory",
          viewerDependent: false,
          settings: [],
        },
        {
          type: "pinned_playlists",
          defaultVisibility: "everyone",
          needsSetup: false,
          activity: null,
          viewerDependent: false,
          settings: [],
        },
        {
          type: "saved_albums",
          defaultVisibility: "everyone",
          needsSetup: false,
          activity: null,
          viewerDependent: false,
          settings: [],
        },
        {
          type: "now_playing",
          defaultVisibility: "everyone",
          needsSetup: false,
          activity: null,
          viewerDependent: true,
          settings: [],
        },
      ],
    });
  });

  app.get("/v1/me/profile", async (request, reply) => {
    try {
      return reply.send(await readOwnProfile(sql, requireUserId(request)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch("/v1/me/profile", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      const displayName = readField(body.displayName, 64, false);
      if (typeof body.bio === "string" && body.bio.trim().length > 300) {
        throw new ApiError(400, "BIO_TOO_LONG", "BIO_TOO_LONG");
      }
      const bio = readField(body.bio, 300);
      const font = readField(body.nameFont, 32);
      const telegram = readField(body.telegramHandle, 33)?.replace(/^@/, "") ??
        (body.telegramHandle === null ? null : undefined);
      if (font && !["medeo", "medeo-pixel", "pixelify", "playfair", "barcode", "broken-fax", "comic"].includes(font)) {
        throw new ApiError(400, "INVALID_NAME_FONT", "INVALID_NAME_FONT");
      }
      if (telegram != null && !/^[a-zA-Z0-9_]{5,32}$/.test(telegram)) {
        throw new ApiError(400, "INVALID_TELEGRAM_HANDLE", "INVALID_TELEGRAM_HANDLE");
      }
      return reply.send(await sql.begin(async (tx) => {
        await tx`update users set
          display_name = case when ${displayName !== undefined} then ${displayName ?? null}::text else display_name end,
          bio = case when ${bio !== undefined} then ${bio ?? null}::text else bio end,
          profile_name_font = case when ${font !== undefined} then ${font ?? null}::text else profile_name_font end,
          telegram_handle = case when ${telegram !== undefined} then ${telegram ?? null}::text else telegram_handle end
          where id = ${userId}`;
        return readOwnProfile(tx, userId);
      }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.put("/v1/me/profile/activity", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { listeningHistory } = (request.body ?? {}) as Record<string, unknown>;
      if (typeof listeningHistory !== "boolean") {
        throw new ApiError(400, "INVALID_ACTIVITY", "INVALID_ACTIVITY");
      }
      return reply.send(await sql.begin(async (tx) => {
        await tx`update users set show_history = ${listeningHistory} where id = ${userId}`;
        return readOwnProfile(tx, userId);
      }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.addContentTypeParser(
    ["image/png", "image/jpeg", "image/jpg", "image/webp"],
    { parseAs: "buffer", bodyLimit: MAX_AVATAR_BYTES + 1024 },
    (_req, body, done) => {
      done(null, body);
    },
  );

  app.post("/v1/me/media/:kind/uploads", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`media-upload:${userId}`, 10, 60_000);
      const { kind } = request.params as { kind?: string };
      if (kind !== "avatar") {
        throw new ApiError(400, "UNSUPPORTED_MEDIA_KIND", "UNSUPPORTED_MEDIA_KIND");
      }
      const body = (request.body ?? {}) as { contentType?: unknown; sizeBytes?: unknown; size?: unknown };
      const rawContentType = typeof body.contentType === "string" ? body.contentType.toLowerCase().trim() : "";
      const contentType = rawContentType === "image/jpg" ? "image/jpeg" : rawContentType;
      const sizeBytes = Number(body.sizeBytes ?? body.size ?? 0);
      if (contentType === "image/gif") {
        throw new ApiError(400, "ANIMATED_IMAGE_NOT_SUPPORTED", "ANIMATED_IMAGE_NOT_SUPPORTED");
      }
      if (!ALLOWED_MEDIA_TYPES.has(contentType)) {
        throw new ApiError(400, "UNSUPPORTED_IMAGE", "UNSUPPORTED_IMAGE");
      }
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_AVATAR_BYTES) {
        throw new ApiError(400, "IMAGE_TOO_LARGE", "IMAGE_TOO_LARGE");
      }
      prunePendingUploads();
      // Replace any abandoned pending avatar uploads from this user so retries never get locked out for 5 minutes
      for (const [id, item] of pendingMediaUploads.entries()) {
        if (item.userId === userId && item.kind === "avatar") {
          pendingMediaUploads.delete(id);
        }
      }
      if (pendingMediaUploads.size >= MAX_PENDING_UPLOADS_GLOBAL) {
        throw new ApiError(429, "TOO_MANY_UPLOADS", "TOO_MANY_UPLOADS");
      }
      const uploadId = crypto.randomUUID();
      const createdAt = Date.now();
      const exp = createdAt + PENDING_UPLOAD_TTL_MS;
      const sig = crypto
        .createHmac("sha256", env.authSecret)
        .update(`upload:${uploadId}:${userId}:${exp}`)
        .digest("base64url");
      pendingMediaUploads.set(uploadId, {
        userId,
        kind: "avatar",
        contentType,
        sizeBytes,
        createdAt,
        buffer: null,
      });
      const url = `${env.publicApiUrl}/v1/media/upload/${uploadId}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
      return reply.status(201).send({
        uploadId,
        method: "PUT",
        url,
        headers: { "content-type": contentType },
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.put("/v1/media/upload/:uploadId", async (request, reply) => {
    try {
      checkRateLimit(`media-put:${request.ip}`, 15, 60_000);
      const { uploadId } = request.params as { uploadId?: string };
      const query = (request.query ?? {}) as { exp?: string; sig?: string };
      const pending = uploadId ? pendingMediaUploads.get(uploadId) : undefined;
      if (!pending) {
        throw new ApiError(404, "UPLOAD_NOT_FOUND", "UPLOAD_NOT_FOUND");
      }
      const exp = Number(query.exp ?? 0);
      const sig = typeof query.sig === "string" ? query.sig : "";
      if (!Number.isFinite(exp) || exp < Date.now() || !sig) {
        throw new ApiError(403, "UPLOAD_SIGNATURE_INVALID", "UPLOAD_SIGNATURE_INVALID");
      }
      const expectedSig = crypto
        .createHmac("sha256", env.authSecret)
        .update(`upload:${uploadId}:${pending.userId}:${exp}`)
        .digest("base64url");
      const a = Buffer.from(sig, "utf8");
      const b = Buffer.from(expectedSig, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new ApiError(403, "UPLOAD_SIGNATURE_INVALID", "UPLOAD_SIGNATURE_INVALID");
      }
      if (pending.buffer) {
        throw new ApiError(409, "UPLOAD_ALREADY_COMPLETED", "UPLOAD_ALREADY_COMPLETED");
      }
      const buf = Buffer.isBuffer(request.body) ? request.body : null;
      if (!buf || buf.length === 0) {
        throw new ApiError(400, "UPLOAD_MISSING", "UPLOAD_MISSING");
      }
      if (buf.length > MAX_AVATAR_BYTES || buf.length !== pending.sizeBytes) {
        throw new ApiError(400, "IMAGE_TOO_LARGE", "IMAGE_TOO_LARGE");
      }
      if (!hasValidImageMagicBytes(buf, pending.contentType)) {
        throw new ApiError(400, "UNSUPPORTED_IMAGE", "UNSUPPORTED_IMAGE");
      }
      pending.buffer = buf;
      return reply.status(200).send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.put("/v1/me/media/:kind", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { kind } = request.params as { kind?: string };
      if (kind !== "avatar") {
        throw new ApiError(400, "UNSUPPORTED_MEDIA_KIND", "UNSUPPORTED_MEDIA_KIND");
      }
      const body = (request.body ?? {}) as { uploadId?: unknown };
      const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
      const pending = pendingMediaUploads.get(uploadId);
      if (!pending || pending.userId !== userId || pending.kind !== "avatar") {
        throw new ApiError(404, "UPLOAD_NOT_FOUND", "UPLOAD_NOT_FOUND");
      }
      if (!pending.buffer) {
        throw new ApiError(400, "UPLOAD_MISSING", "UPLOAD_MISSING");
      }
      const dataUrl = `data:${pending.contentType};base64,${pending.buffer.toString("base64")}`;
      pendingMediaUploads.delete(uploadId);
      await sql`update users set avatar_url = ${dataUrl} where id = ${userId}`;
      return reply.send({ url: dataUrl });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete("/v1/me/media/:kind", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { kind } = request.params as { kind?: string };
      if (kind !== "avatar") {
        throw new ApiError(400, "UNSUPPORTED_MEDIA_KIND", "UNSUPPORTED_MEDIA_KIND");
      }
      await sql`update users set avatar_url = null where id = ${userId}`;
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.put("/v1/me/profile/layout", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      return reply.send(await sql.begin(async (tx) => {
        const [row] = await tx`select profile_layout, profile_revision from users where id = ${userId} for update`;
        if (!row) throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
        if (body.revision !== row.profile_revision) {
          throw new ApiError(409, "LAYOUT_REVISION_CONFLICT", "LAYOUT_REVISION_CONFLICT");
        }
        const layout = parseLayout(body, row.profile_layout ?? defaultLayout());
        await tx`update users set profile_layout = ${tx.json(layout)},
          profile_revision = profile_revision + 1 where id = ${userId}`;
        return readOwnProfile(tx, userId);
      }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/profiles", async (request, reply) => {
    try {
      const query = request.query as Record<string, unknown>;
      const q = String(query.q ?? "").trim().replace(/^@/, "").slice(0, 100);
      const limit = Math.max(1, Math.min(50, int(query.limit, 20)));
      if (!q) return reply.send({ items: [] });
      const rows = await sql`select id, username, display_name, avatar_url, bio from users
        where is_public and (strpos(lower(coalesce(username, '')), lower(${q})) > 0
          or strpos(lower(coalesce(display_name, '')), lower(${q})) > 0)
        order by (lower(username) = lower(${q})) desc nulls last, username, id limit ${limit}`;
      return reply.send({ items: rows.map((row) => ({ ...friendUser(row), bio: row.bio ?? null })) });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/profiles/:ref", async (request, reply) => {
    try {
      const viewerId = optionalUserId(request);
      const { ref: rawRef } = request.params as { ref?: string };
      const ref = (rawRef ?? "").trim().replace(/^@/, "");
      if (!ref) throw new ApiError(400, "INVALID_PROFILE_REF", "INVALID_PROFILE_REF");

      const rows = UUID_RE.test(ref)
        ? await sql`
            select u.*,
              dc.provider_user_id as dc_provider_user_id,
              dc.display_name as dc_display_name,
              dc.avatar_url as dc_avatar_url
            from users u
            left join user_oauth_connections dc on dc.user_id = u.id and dc.provider = 'discord'
            where u.id = ${ref}
            limit 1
          `
        : await sql`
            select u.*,
              dc.provider_user_id as dc_provider_user_id,
              dc.display_name as dc_display_name,
              dc.avatar_url as dc_avatar_url
            from users u
            left join user_oauth_connections dc on dc.user_id = u.id and dc.provider = 'discord'
            where lower(u.username) = ${ref.toLowerCase()}
            limit 1
          `;

      const row = rows[0];
      if (!row) throw new ApiError(404, "PROFILE_NOT_FOUND", "PROFILE_NOT_FOUND");

      const isOwner = Boolean(viewerId && String(row.id) === viewerId);
      if (!isOwner && !row.is_public) {
        throw new ApiError(404, "PROFILE_NOT_FOUND", "PROFILE_NOT_FOUND");
      }
      const id = String(row.id);
      const layout: Layout = row.profile_layout ?? defaultLayout();
      const pinned = [...layout.columns, ...layout.hidden].flat()
        .find((entry) => entry.type === "pinned_playlists");
      const selection = pinned?.settings?.playlistIds;
      const playlistIds = Array.isArray(selection)
        ? selection.filter((value): value is string => typeof value === "string")
        : null;
      const [friendRows, relations, columns] = await Promise.all([
        sql`select u.id, u.username, u.display_name, u.avatar_url, u.is_public, count(*) over () as count
          from users u where exists (
            select 1 from friend_requests f where f.status = 'accepted'
              and ((f.requester_id = ${id} and f.recipient_id = u.id)
                or (f.recipient_id = ${id} and f.requester_id = u.id))
          ) order by u.is_public desc, u.username, u.id limit 6`,
        viewerId && !isOwner ? sql`select status, requester_id, updated_at
          from friend_requests where (requester_id = ${viewerId} and recipient_id = ${id})
            or (requester_id = ${id} and recipient_id = ${viewerId})
          order by (status = 'accepted') desc, (status = 'pending') desc, updated_at desc limit 1` : [],
        buildProfileColumns(id, isOwner, isOwner || Boolean(row.show_history), playlistIds),
      ]);
      const relation = relations[0];
      const friendship = !viewerId || isOwner ? null
        : relation?.status === "accepted" ? { status: "friends", since: iso(relation.updated_at) }
        : relation?.status === "pending" ? { status: relation.requester_id === viewerId ? "sent" : "received" }
        : { status: "none" };
      const modules = new Map(columns.flat().map((module) => [module.type, module]));
      const placed = new Set([...layout.columns, ...layout.hidden].flat().map((entry) => entry.type));
      const defaultModules = defaultLayout().columns.flat();
      for (const entry of defaultModules) {
        if (!placed.has(entry.type)) {
          const destination = entry.type === "top_artists" ? 0 : 1;
          layout.columns[destination].push(entry);
        }
      }
      const render = (groups: LayoutModule[][]) => groups.map((group) => group.flatMap((entry) => {
        if (!isOwner && entry.visibility === "friends" && friendship?.status !== "friends") return [];
        if (!isOwner && !row.show_history && ["top_tracks", "top_artists", "recent_tracks"].includes(entry.type)) return [];
        if (!isOwner && entry.type === "now_playing" && !row.show_activity) return [];
        const module = modules.get(entry.type);
        return [{ ...(module ?? { state: "empty" }), ...entry }];
      }));

      return reply.send({
        user: buildProfileUser(row),
        isOwner,
        friends: { count: Number(friendRows[0]?.count ?? 0), preview: friendRows.filter((friend) => friend.is_public || isOwner).map(friendUser) },
        friendship,
        columns: render(layout.columns),
        ...(isOwner ? { hidden: render(layout.hidden) } : {}),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
