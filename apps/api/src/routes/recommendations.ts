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

      const items: DailyMixItem[] = ranked.map(([artist, bucket], index) => ({
        id: `mix-${day}-${index + 1}`,
        title: `Mix ${index + 1}`,
        description: `Baseado em ${artist}`,
        clusterArtists: [artist],
        trackCount: bucket.tracks.length,
        tracks: bucket.tracks.slice(0, 50),
      }));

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
      const rows = await sql`select artist->>'id' as id, artist->>'name' as name, count(*) as plays from playback_events e join tracks t on t.id = e.track_id cross join lateral jsonb_array_elements(t.artists) artist where e.user_id = ${userId} group by artist->>'id', artist->>'name' order by count(*) desc limit 12`;
      const totalPlays = rows.reduce((sum: number, r: any) => sum + Number(r.plays ?? 0), 0) || 1;
      const items = rows.map((r: any) => ({ id: String(r.id ?? r.name), label: String(r.name ?? "Artista"), artist: { id: r.id ? String(r.id) : null, name: String(r.name ?? "Artista") }, share: Number(r.plays ?? 0) / totalPlays }));
      return reply.send({ items });
    } catch (error) { return sendError(reply, error); }
  });

  app.get("/v1/me/wave", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const query = request.query as { k?: string | number; exclude?: string; style?: string; discovery?: string };
      const limit = Math.min(100, Math.max(1, int(query.k, 20)));
      const exclude = (query.exclude ?? "").split(",").map((id) => id.trim()).filter(Boolean).slice(0, 200);
      const rows = await sql`select t.*, count(e.id) as plays, count(l.track_id) as liked from tracks t left join playback_events e on e.track_id = t.id and e.user_id = ${userId} left join likes l on l.track_id = t.id and l.user_id = ${userId} where not (t.id = any(${exclude}::text[])) and not exists(select 1 from hidden_recommendations h where h.user_id = ${userId} and h.track_id = t.id) and (${query.style ?? ""} = '' or exists(select 1 from jsonb_array_elements(t.artists) a where a->>'id' = ${query.style ?? ""} or lower(a->>'name') = lower(${query.style ?? ""}))) group by t.id order by case when ${query.discovery ?? "balanced"} = 'familiar' then count(e.id) * 2 + count(l.track_id) when ${query.discovery ?? "balanced"} = 'fresh' then 1 - count(e.id) else count(e.id) + count(l.track_id) end desc, t.id limit ${limit}`;
      return reply.send({ batchId: randomUUID(), items: rows.map((r: any) => rowToTrack(r)) });
    } catch (error) { return sendError(reply, error); }
  });
}
