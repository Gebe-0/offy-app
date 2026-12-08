import type { FastifyInstance } from "fastify";
import { sql } from "../db.js";
import { ApiError, int, requireUserId, sendError } from "../http.js";

export async function registerNotificationRoutes(app: FastifyInstance): Promise<void> {
  app.get("/v1/me/notifications", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const query = request.query as { limit?: string | number };
      const limit = Math.min(100, Math.max(1, int(query.limit, 30)));
      const rows = await sql`select n.id, n.kind, n.data, n.read_at, n.created_at, u.id as actor_id, u.username, u.display_name, u.avatar_url from user_notifications n left join users u on u.id = n.actor_user_id where n.user_id = ${userId} order by n.created_at desc limit ${limit}`;
      const [count] = await sql`select count(*)::int as count from user_notifications where user_id = ${userId} and read_at is null`;
      return reply.send({ items: rows.map((r: any) => ({ id: String(r.id), kind: r.kind, data: (r.data && typeof r.data === "object" ? r.data : {}), actor: { id: r.actor_id ? String(r.actor_id) : "", username: r.username ?? null, displayName: r.display_name ?? null, avatarUrl: r.avatar_url ?? null }, readAt: r.read_at?.toISOString() ?? null, createdAt: r.created_at.toISOString() })), nextCursor: null, unreadCount: Number(count?.count ?? 0) });
    } catch (error) { return sendError(reply, error); }
  });
  app.patch("/v1/me/notifications", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const body = (request.body ?? {}) as { read?: unknown };
      if (body.read !== true) throw new ApiError(400, "INVALID_NOTIFICATION_UPDATE", "INVALID_NOTIFICATION_UPDATE");
      await sql`update user_notifications set read_at = now() where user_id = ${userId} and read_at is null`;
      return reply.status(204).send();
    } catch (error) { return sendError(reply, error); }
  });
  app.patch("/v1/me/notifications/:notificationId", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { notificationId } = request.params as { notificationId: string };
      await sql`update user_notifications set read_at = now() where id::text = ${notificationId} and user_id = ${userId}`;
      return reply.status(204).send();
    } catch (error) { return sendError(reply, error); }
  });
  app.delete("/v1/me/notifications/:notificationId", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { notificationId } = request.params as { notificationId: string };
      await sql`delete from user_notifications where id::text = ${notificationId} and user_id = ${userId}`;
      return reply.status(204).send();
    } catch (error) { return sendError(reply, error); }
  });
}
