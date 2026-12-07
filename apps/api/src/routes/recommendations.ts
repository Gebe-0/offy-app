import type { FastifyInstance } from "fastify";
import type { DailyMixItem, DailyMixesResponse } from "@offy/contracts";
import { sql } from "../db.js";
import { requireUserId, sendError } from "../http.js";
import { rowToTrack } from "../tracks.js";
import { randomUUID } from "node:crypto";
import { int } from "../http.js";

/**
 * Mixes diários: agrupa o histórico do usuário por artista principal,
 * preenche com o que ele mais ouviu e devolve 3 blocos estáveis por dia.
 */
export async function registerRecommendationRoutes(app: FastifyInstance): Promise<void> {
  const dailyMixesHandler = async (request: any, reply: any) => {
    try {
      const userId = requireUserId(request);

      const rows = await sql`
        select t.*, count(*) as plays, max(e.created_at) as last_at
        from playback_events e join tracks t on t.id = e.track_id
        where e.user_id = ${userId}
        group by t.id
        order by count(*) desc
        limit 200
      `;

      if (rows.length === 0) {
        return reply.send({ items: [], generatedAt: new Date().toISOString() });
      }

      const byArtist = new Map<string, { tracks: any[]; plays: number }>();
      for (const row of rows as any[]) {
        const track = rowToTrack(row);
        const key = track.artists[0]?.name ?? "OFFY Mix";
        const bucket = byArtist.get(key) ?? { tracks: [], plays: 0 };
        bucket.tracks.push(track);
        bucket.plays += Number(row.plays ?? 0);
        byArtist.set(key, bucket);
      }

      const ranked = [...byArtist.entries()].sort((a, b) => b[1].plays - a[1].plays).slice(0, 3);
      const day = new Date().toISOString().slice(0, 10);

      const items: DailyMixItem[] = ranked.map(([artist, bucket], index) => {
        const tracks = bucket.tracks.slice(0, 50);
        return {
          id: `mix-${day}-${index + 1}`,
          title: `Mix ${index + 1}`,
          description: `Baseado em ${artist}`,
          clusterArtists: [artist],
          trackCount: tracks.length,
          tracks,
        };
      });

      const payload: DailyMixesResponse = { items, generatedAt: new Date().toISOString() };
      return reply.send(payload);
    } catch (error) {
      return sendError(reply, error);
    }
  };
  app.get("/v1/me/recommendations/daily-mixes", dailyMixesHandler);
  app.get("/v1/me/mixes", dailyMixesHandler);

  app.get("/v1/me/wave/styles", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const rows = await sql`
        select
          max(nullif(trim(artist->>'id'), '')) as id,
          (array_agg(trim(artist->>'name') order by e.created_at desc))[1] as name,
          count(*)::int as plays
        from playback_events e
        join tracks t on t.id = e.track_id
        cross join lateral jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) artist
        where e.user_id = ${userId}
          and nullif(trim(artist->>'name'), '') is not null
        group by lower(trim(artist->>'name'))
        order by count(*) desc, lower(trim(artist->>'name')) asc
        limit 12
      `;
      const seen = new Set<string>();
      const uniqueRows = rows.filter((r: any) => {
        const key = String(r.name ?? "").trim().toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const totalPlays = uniqueRows.reduce((sum: number, r: any) => sum + Number(r.plays ?? 0), 0) || 1;
      const items = uniqueRows.map((r: any) => {
        const name = String(r.name ?? "Artista").trim();
        const id = r.id ? String(r.id) : name;
        return {
          id,
          label: name,
          artist: { id: r.id ? String(r.id) : null, name },
          share: Number(r.plays ?? 0) / totalPlays,
        };
      });
      return reply.send({ items });
    } catch (error) { return sendError(reply, error); }
  });

  app.get("/v1/me/wave", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const query = request.query as {
        k?: string | number;
        exclude?: string | string[];
        style?: string | string[];
        discovery?: string;
      };
      const limit = Math.min(100, Math.max(1, int(query.k, 20)));
      const rawExclude = Array.isArray(query.exclude) ? query.exclude.join(",") : String(query.exclude ?? "");
      const rawStyle = Array.isArray(query.style) ? query.style.join(",") : String(query.style ?? "");
      const exclude = rawExclude.split(",").map((id) => id.trim()).filter(Boolean).slice(0, 200);
      const styles = rawStyle.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 20);
      const stylesLower = styles.map((s) => s.toLowerCase());
      const discovery = query.discovery ?? "balanced";
      const rows = await sql`
        with user_artists as (
          select distinct lower(trim(a->>'name')) as artist_name
          from (
            select t.artists from playback_events e join tracks t on t.id = e.track_id where e.user_id = ${userId}
            union all
            select t.artists from likes l join tracks t on t.id = l.track_id where l.user_id = ${userId}
          ) src
          cross join lateral jsonb_array_elements(coalesce(src.artists, '[]'::jsonb)) a
          where nullif(trim(a->>'name'), '') is not null
        ),
        seed_artists as (
          select distinct lower(trim(a->>'name')) as artist_name
          from tracks t
          cross join lateral jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) a
          where ${styles.length > 0}
            and (
              a->>'id' = any(${sql.array(styles, 25)}::text[])
              or lower(trim(a->>'name')) = any(${sql.array(stylesLower, 25)}::text[])
            )
            and nullif(trim(a->>'name'), '') is not null
        ),
        related_artists as (
          select distinct lower(trim(co->>'name')) as artist_name
          from tracks t
          cross join lateral jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) main_a
          cross join lateral jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) co
          where nullif(trim(co->>'name'), '') is not null
            and (
              (${styles.length > 0} and lower(trim(main_a->>'name')) in (select artist_name from seed_artists))
              or (${styles.length === 0} and lower(trim(main_a->>'name')) in (select artist_name from user_artists))
            )
        ),
        scored as (
          select
            t.*,
            count(e.id)::int as plays,
            count(distinct l.track_id)::int as liked,
            exists(
              select 1 from jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) a
              where a->>'id' = any(${sql.array(styles, 25)}::text[])
                 or lower(trim(a->>'name')) = any(${sql.array(stylesLower, 25)}::text[])
            ) as is_exact_style,
            exists(
              select 1 from jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) a
              where lower(trim(a->>'name')) in (select artist_name from user_artists)
            ) as is_user_artist,
            exists(
              select 1 from jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) a
              where lower(trim(a->>'name')) in (select artist_name from related_artists)
            ) as is_related_artist
          from tracks t
          left join playback_events e on e.track_id = t.id and e.user_id = ${userId}
          left join likes l on l.track_id = t.id and l.user_id = ${userId}
          where not (t.id = any(${sql.array(exclude, 25)}::text[]))
            and not exists(select 1 from hidden_recommendations h where h.user_id = ${userId} and h.track_id = t.id)
            and not exists(
              select 1
              from hidden_recommendations ha
              join tracks ht on ht.id = ha.track_id
              cross join lateral jsonb_array_elements(coalesce(ht.artists, '[]'::jsonb)) ha_a
              cross join lateral jsonb_array_elements(coalesce(t.artists, '[]'::jsonb)) ta
              where ha.user_id = ${userId}
                and ha.kind = 'artist'
                and lower(trim(ta->>'name')) = lower(trim(ha_a->>'name'))
                and nullif(trim(ha_a->>'name'), '') is not null
            )
          group by t.id
        )
        select *
        from scored
        where
          case
            when ${styles.length > 0} then (is_exact_style or is_related_artist)
            when exists(select 1 from user_artists) then (is_user_artist or is_related_artist)
            else true
          end
        order by
          (case when ${styles.length > 0} and is_exact_style then 2 when is_user_artist then 1 else 0 end) desc,
          case
            when ${discovery} = 'familiar' then (plays * 2 + liked)
            when ${discovery} = 'fresh' then (case when plays = 0 then 10 else -plays end)
            else (plays + liked)
          end desc,
          md5(id || ${userId})
        limit ${limit}
      `;
      return reply.send({ batchId: randomUUID(), items: rows.map((r: any) => rowToTrack(r)) });
    } catch (error) { return sendError(reply, error); }
  });
}
