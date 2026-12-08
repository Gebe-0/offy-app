import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes, randomInt } from "node:crypto";
import { sql } from "../db.js";
import { env } from "../env.js";
import { ApiError, requireUserId, sendError } from "../http.js";
import { verifyAccessToken } from "../auth.js";
import { checkRateLimit } from "../rateLimit.js";
import { allowedOrigins } from "../server.js";
import { escapeHtml } from "./share.js";

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_ROOMS = 2000;
const MAX_PARTICIPANTS = 50;
const MAX_SUBSCRIBERS = 100;
const MAX_SUBSCRIBERS_PER_USER = 4;
const MAX_SSE_TICKETS = 10_000;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const MAX_TRACK_JSON_BYTES = 8 * 1024;
const TICKET_TTL_MS = 30_000;

interface JamTicket {
  userId: string;
  code: string;
  expiresAt: number;
}

const sseTickets = new Map<string, JamTicket>();

function issueSseTicket(userId: string, code: string): string {
  const now = Date.now();
  if (sseTickets.size >= MAX_SSE_TICKETS) {
    for (const [k, v] of sseTickets.entries()) {
      if (now > v.expiresAt) sseTickets.delete(k);
    }
    if (sseTickets.size >= MAX_SSE_TICKETS) {
      throw new ApiError(429, "TOO_MANY_TICKETS", "TOO_MANY_TICKETS");
    }
  }
  const ticket = randomBytes(24).toString("base64url");
  sseTickets.set(ticket, { userId, code, expiresAt: now + TICKET_TTL_MS });
  return ticket;
}

function consumeSseTicket(ticket: string, code: string): string | null {
  const entry = sseTickets.get(ticket);
  if (!entry) return null;
  sseTickets.delete(ticket);
  if (entry.expiresAt < Date.now() || entry.code !== code) return null;
  return entry.userId;
}

function validateTrackPayload(track: unknown): unknown {
  if (track === null || track === undefined) return null;
  if (typeof track !== "object" || Array.isArray(track)) {
    throw new ApiError(400, "INVALID_TRACK", "INVALID_TRACK");
  }
  const serialized = JSON.stringify(track);
  if (serialized.length > MAX_TRACK_JSON_BYTES) {
    throw new ApiError(400, "TRACK_PAYLOAD_TOO_LARGE", "TRACK_PAYLOAD_TOO_LARGE");
  }
  return track;
}

function resolveSseCorsOrigin(originHeader: string | undefined): string | null {
  if (!originHeader) return null;
  for (const rule of allowedOrigins) {
    if (typeof rule === "string" && rule === originHeader) return originHeader;
    if (rule instanceof RegExp && rule.test(originHeader)) return originHeader;
  }
  return null;
}

function generateCode(): string {
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARS[randomInt(0, CODE_CHARS.length)];
  }
  return code;
}

export interface JamParticipant {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl?: string | null;
  isHost: boolean;
  joinedAt: number;
}

export interface JamSubscriber {
  userId: string;
  send: (event: string, data: unknown) => void;
  close: () => void;
}

export interface JamRoom {
  code: string;
  hostId: string;
  hostName: string;
  createdAt: number;
  currentTrack: unknown | null;
  status: "playing" | "paused" | "idle";
  positionMs: number;
  updatedAt: number;
  allowGuestControl: boolean;
  queue: unknown[];
  participants: Map<string, JamParticipant>;
  subscribers: Set<JamSubscriber>;
}

const rooms = new Map<string, JamRoom>();

function closeRoom(code: string, room: JamRoom, reason: string) {
  broadcast(room, "jam_closed", { reason });
  for (const sub of room.subscribers) {
    try {
      sub.close();
    } catch {
      // ignore
    }
  }
  room.subscribers.clear();
  rooms.delete(code);
}

function cleanupInactiveRooms() {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    const noSubscribersTimeout =
      room.subscribers.size === 0 && now - room.updatedAt > 15 * 60 * 1000;
    const maxLifetimeTimeout = now - room.updatedAt > 12 * 60 * 60 * 1000;
    if (noSubscribersTimeout || maxLifetimeTimeout) {
      closeRoom(code, room, "timeout");
    }
  }
}

function sanitizeRoom(room: JamRoom) {
  return {
    code: room.code,
    hostId: room.hostId,
    hostName: room.hostName,
    createdAt: room.createdAt,
    currentTrack: room.currentTrack,
    status: room.status,
    positionMs: room.positionMs,
    updatedAt: room.updatedAt,
    allowGuestControl: room.allowGuestControl,
    queue: room.queue,
    participants: Array.from(room.participants.values()),
  };
}

function disconnectUserStreams(room: JamRoom, userId: string) {
  for (const sub of Array.from(room.subscribers)) {
    if (sub.userId === userId) {
      sub.close();
    }
  }
}

function broadcast(room: JamRoom, event: string, data: unknown) {
  for (const sub of room.subscribers) {
    try {
      sub.send(event, data);
    } catch {
      // cleaned up on close
    }
  }
}

function getUserIdFromSseRequest(request: FastifyRequest, code: string): string {
  const query = request.query as Record<string, unknown>;
  if (typeof query.ticket === "string" && query.ticket) {
    const uid = consumeSseTicket(query.ticket, code);
    if (uid) return uid;
    throw new ApiError(401, "INVALID_OR_EXPIRED_TICKET", "UNAUTHORIZED");
  }
  const header = request.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    const payload = verifyAccessToken(header.slice(7));
    if (payload?.sub) return payload.sub;
  }
  // Fallback legado apenas para clientes antigos no endpoint SSE
  if (typeof query.token === "string" && query.token) {
    const payload = verifyAccessToken(query.token);
    if (payload?.sub) return payload.sub;
  }
  throw new ApiError(401, "UNAUTHORIZED", "UNAUTHORIZED");
}

async function getUserInfo(userId: string) {
  const rows = await sql`
    select id, username, display_name, avatar_url from users where id = ${userId} limit 1
  `;
  const row = rows[0];
  return {
    userId: String(row?.id ?? userId),
    username: String(row?.username ?? "offy_user"),
    displayName: String(row?.display_name ?? row?.username ?? "Membro"),
    avatarUrl: (row?.avatar_url as string | null) ?? null,
  };
}

export async function registerJamRoutes(app: FastifyInstance): Promise<void> {
  const cleanupTimer = setInterval(cleanupInactiveRooms, 60 * 1000);
  cleanupTimer.unref?.();
  app.addHook("onClose", async () => {
    clearInterval(cleanupTimer);
  });

  // Criar sala de Jam
  app.post("/v1/jam/create", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`jam:create:${userId}`, 10);
      if (rooms.size >= MAX_ROOMS) {
        throw new ApiError(503, "Limite de salas Jam atingido.", "JAM_CAPACITY_REACHED");
      }
      const user = await getUserInfo(userId);

      // Fecha salas antigas do mesmo host
      for (const [existingCode, existingRoom] of rooms.entries()) {
        if (existingRoom.hostId === userId) {
          closeRoom(existingCode, existingRoom, "host_recreated");
        }
      }

      let code = generateCode();
      while (rooms.has(code)) {
        code = generateCode();
      }

      const body = (request.body ?? {}) as {
        allowGuestControl?: boolean;
        currentTrack?: unknown;
        positionMs?: number;
        status?: "playing" | "paused" | "idle";
      };

      const safeCurrentTrack = validateTrackPayload(body.currentTrack);
      const rawPos = Number(body.positionMs ?? 0);
      const safePositionMs =
        Number.isFinite(rawPos) && rawPos >= 0 ? Math.floor(rawPos) : 0;
      const safeStatus: "playing" | "paused" | "idle" =
        body.status === "playing" ||
        body.status === "paused" ||
        body.status === "idle"
          ? body.status
          : safeCurrentTrack
            ? "playing"
            : "idle";
      const safeAllowGuestControl =
        typeof body.allowGuestControl === "boolean"
          ? body.allowGuestControl
          : true;

      const room: JamRoom = {
        code,
        hostId: userId,
        hostName: user.displayName,
        createdAt: Date.now(),
        currentTrack: safeCurrentTrack,
        status: safeStatus,
        positionMs: safePositionMs,
        updatedAt: Date.now(),
        allowGuestControl: safeAllowGuestControl,
        queue: [],
        participants: new Map([
          [
            userId,
            {
              ...user,
              isHost: true,
              joinedAt: Date.now(),
            },
          ],
        ]),
        subscribers: new Set(),
      };

      rooms.set(code, room);

      return reply.send({
        ok: true,
        room: sanitizeRoom(room),
        jamUrl: `offy://jam?id=${code}`,
        shareUrl: `${env.publicApiUrl}/jam/${code}`,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Entrar em uma sala existente
  app.post("/v1/jam/:code/join", async (request, reply) => {
    try {
      checkRateLimit(`jam:join:${request.ip}`, 30);
      const userId = requireUserId(request);
      const params = request.params as { code?: string };
      const code = (params.code ?? "").toUpperCase().trim();

      let room = rooms.get(code);
      if (!room) {
        throw new ApiError(404, "Sessão Jam não encontrada.", "JAM_NOT_FOUND");
      }
      if (!room.participants.has(userId) && room.participants.size >= MAX_PARTICIPANTS) {
        throw new ApiError(403, "Sessão Jam lotada.", "JAM_ROOM_FULL");
      }

      const user = await getUserInfo(userId);
      const latestRoom = rooms.get(code);
      if (!latestRoom || latestRoom !== room) {
        throw new ApiError(404, "Sessão Jam não encontrada.", "JAM_NOT_FOUND");
      }
      room = latestRoom;
      if (!room.participants.has(userId) && room.participants.size >= MAX_PARTICIPANTS) {
        throw new ApiError(403, "Sessão Jam lotada.", "JAM_ROOM_FULL");
      }
      const isHost = room.hostId === userId;

      // Remove de outras salas onde o usuário estava participando
      for (const [existingCode, existingRoom] of rooms.entries()) {
        if (existingCode !== code && existingRoom.participants.has(userId)) {
          if (existingRoom.hostId === userId) {
            closeRoom(existingCode, existingRoom, "host_recreated");
          } else {
            existingRoom.participants.delete(userId);
            disconnectUserStreams(existingRoom, userId);
            broadcast(existingRoom, "participant_left", {
              userId,
              participants: Array.from(existingRoom.participants.values()),
            });
          }
        }
      }

      room.participants.set(userId, {
        ...user,
        isHost,
        joinedAt: Date.now(),
      });

      broadcast(room, "participant_joined", {
        user: { ...user, isHost },
        participants: Array.from(room.participants.values()),
      });

      return reply.send({
        ok: true,
        room: sanitizeRoom(room),
        jamUrl: `offy://jam?id=${code}`,
        shareUrl: `${env.publicApiUrl}/jam/${code}`,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Obter detalhes da sala (polling ou leitura direta)
  app.get("/v1/jam/:code", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const params = request.params as { code?: string };
      const code = (params.code ?? "").toUpperCase().trim();

      const room = rooms.get(code);
      if (!room) {
        throw new ApiError(404, "Sessão Jam não encontrada.", "JAM_NOT_FOUND");
      }
      if (!room.participants.has(userId)) {
        throw new ApiError(403, "Você não está nesta Jam.", "NOT_IN_JAM");
      }

      return reply.send({
        ok: true,
        room: sanitizeRoom(room),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Emite ticket efêmero de uso único para autenticar EventSource sem expor JWT na URL
  app.post("/v1/jam/:code/ticket", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`jam:ticket:${userId}`, 30);
      const params = request.params as { code?: string };
      const code = (params.code ?? "").toUpperCase().trim();

      const room = rooms.get(code);
      if (!room) throw new ApiError(404, "Sessão Jam não encontrada.", "JAM_NOT_FOUND");
      if (!room.participants.has(userId)) {
        throw new ApiError(403, "Você não está nesta Jam.", "NOT_IN_JAM");
      }

      return reply.send({ ticket: issueSseTicket(userId, code), expiresInMs: TICKET_TTL_MS });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Configurações da sala (Host apenas)
  app.post("/v1/jam/:code/settings", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const params = request.params as { code?: string };
      const code = (params.code ?? "").toUpperCase().trim();

      const room = rooms.get(code);
      if (!room) throw new ApiError(404, "Sessão não encontrada.", "JAM_NOT_FOUND");
      if (room.hostId !== userId) {
        throw new ApiError(403, "Apenas o Host pode alterar as configurações da Jam.", "NOT_HOST");
      }

      const body = (request.body ?? {}) as { allowGuestControl?: boolean };
      if (typeof body.allowGuestControl === "boolean") {
        room.allowGuestControl = body.allowGuestControl;
      }
      room.updatedAt = Date.now();

      broadcast(room, "settings_updated", {
        allowGuestControl: room.allowGuestControl,
      });

      return reply.send({ ok: true, room: sanitizeRoom(room) });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Sair da sala
  app.post("/v1/jam/:code/leave", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const params = request.params as { code?: string };
      const code = (params.code ?? "").toUpperCase().trim();

      const room = rooms.get(code);
      if (!room) return reply.send({ ok: true });

      if (room.hostId === userId) {
        closeRoom(code, room, "host_left");
      } else {
        room.participants.delete(userId);
        disconnectUserStreams(room, userId);
        broadcast(room, "participant_left", {
          userId,
          participants: Array.from(room.participants.values()),
        });
      }

      return reply.send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Fila da Jam: Adicionar música
  app.post("/v1/jam/:code/queue", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const params = request.params as { code?: string };
      const code = (params.code ?? "").toUpperCase().trim();

      const room = rooms.get(code);
      if (!room) throw new ApiError(404, "Sessão não encontrada.", "JAM_NOT_FOUND");
      if (!room.participants.has(userId)) throw new ApiError(403, "Você não está nesta Jam.", "NOT_IN_JAM");

      if (!room.allowGuestControl && room.hostId !== userId) {
        throw new ApiError(403, "Apenas o Host pode adicionar faixas à fila.", "GUEST_CONTROL_DISABLED");
      }

      const body = (request.body ?? {}) as { track?: unknown };
      if (body.track) {
        if (room.queue.length >= 100) {
          throw new ApiError(400, "A fila atingiu o limite máximo de 100 faixas.", "QUEUE_LIMIT_REACHED");
        }
        room.queue.push(validateTrackPayload(body.track));
        room.updatedAt = Date.now();
        broadcast(room, "queue_updated", { queue: room.queue });
      }

      return reply.send({ ok: true, queue: room.queue });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Fila da Jam: Remover música
  app.delete("/v1/jam/:code/queue/:trackId", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const params = request.params as { code?: string; trackId?: string };
      const code = (params.code ?? "").toUpperCase().trim();
      const trackId = params.trackId ?? "";

      const room = rooms.get(code);
      if (!room) throw new ApiError(404, "Sessão não encontrada.", "JAM_NOT_FOUND");
      if (!room.participants.has(userId)) throw new ApiError(403, "Você não está nesta Jam.", "NOT_IN_JAM");

      if (!room.allowGuestControl && room.hostId !== userId) {
        throw new ApiError(403, "Apenas o Host pode gerenciar a fila.", "GUEST_CONTROL_DISABLED");
      }

      room.queue = room.queue.filter((t: any) => t?.id !== trackId);
      room.updatedAt = Date.now();
      broadcast(room, "queue_updated", { queue: room.queue });

      return reply.send({ ok: true, queue: room.queue });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Sincronizar estado (Play / Pause / Seek / Nova Faixa)
  app.post("/v1/jam/:code/sync", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`jam:sync:${userId}`, 90, 60_000);
      const params = request.params as { code?: string };
      const code = (params.code ?? "").toUpperCase().trim();

      const room = rooms.get(code);
      if (!room) throw new ApiError(404, "Sessão não encontrada.", "JAM_NOT_FOUND");
      if (!room.participants.has(userId)) throw new ApiError(403, "Você não está nesta Jam.", "NOT_IN_JAM");

      // Validação de permissão para convidados
      if (!room.allowGuestControl && room.hostId !== userId) {
        throw new ApiError(403, "O Host desativou o controle para convidados.", "GUEST_CONTROL_DISABLED");
      }

      const body = (request.body ?? {}) as {
        action: "PLAY" | "PAUSE" | "SEEK" | "TRACK_CHANGE" | "SKIP_NEXT" | "SKIP_PREV";
        track?: unknown;
        positionMs?: number;
      };
      const allowedActions = new Set(["PLAY", "PAUSE", "SEEK", "TRACK_CHANGE", "SKIP_NEXT", "SKIP_PREV"]);
      if (typeof body.action !== "string" || !allowedActions.has(body.action)) {
        throw new ApiError(400, "Ação de sincronização inválida.", "INVALID_SYNC_ACTION");
      }

      const safePos = (pos: unknown) => {
        const n = Number(pos);
        return Number.isFinite(n) ? Math.max(0, n) : 0;
      };

      const now = Date.now();
      if (body.action === "TRACK_CHANGE" && body.track !== undefined) {
        room.currentTrack = validateTrackPayload(body.track);
        room.positionMs = safePos(body.positionMs);
        room.status = "playing";
        room.updatedAt = now;
      } else if (body.action === "PLAY") {
        room.status = "playing";
        if (body.positionMs !== undefined) {
          room.positionMs = safePos(body.positionMs);
        }
        room.updatedAt = now;
      } else if (body.action === "PAUSE") {
        room.status = "paused";
        if (body.positionMs !== undefined) {
          room.positionMs = safePos(body.positionMs);
        }
        room.updatedAt = now;
      } else if (body.action === "SEEK") {
        room.positionMs = safePos(body.positionMs);
        room.updatedAt = now;
      } else {
        room.updatedAt = now;
      }

      broadcast(room, "sync", {
        action: body.action,
        track: room.currentTrack,
        status: room.status,
        positionMs: room.positionMs,
        updatedAt: room.updatedAt,
        senderId: userId,
      });

      return reply.send({ ok: true, room: sanitizeRoom(room) });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Stream Server-Sent Events (SSE) nativo e resiliente com hijack
  app.get("/v1/jam/:code/events", async (request, reply) => {
    try {
      const params = request.params as { code?: string };
      const code = (params.code ?? "").toUpperCase().trim();
      const userId = getUserIdFromSseRequest(request, code);

      // Enforce active subscription before hijacking SSE (covers ?ticket= / ?token= auth)
      const [subUser] = await sql`
        select role, subscription_lifetime, subscription_expires_at
        from users where id = ${userId} limit 1
      `;
      if (!subUser) {
        return reply.status(401).send({ code: "UNAUTHORIZED", message: "Unauthorized" });
      }
      const subActive =
        subUser.role === "admin" ||
        Boolean(subUser.subscription_lifetime) ||
        (subUser.subscription_expires_at != null &&
          new Date(subUser.subscription_expires_at).getTime() > Date.now());
      if (!subActive) {
        return reply.status(402).send({ code: "SUBSCRIPTION_REQUIRED", message: "Subscription required" });
      }

      const room = rooms.get(code);
      if (!room) {
        return reply.status(404).send({ code: "JAM_NOT_FOUND", message: "Jam not found" });
      }

      if (!room.participants.has(userId)) {
        return reply.status(403).send({ code: "NOT_IN_JAM", message: "Must join room before subscribing to events." });
      }
      if (room.subscribers.size >= MAX_SUBSCRIBERS) {
        return reply.status(429).send({ code: "TOO_MANY_CONNECTIONS", message: "Too many active stream connections." });
      }
      let userSubs = 0;
      for (const s of room.subscribers) {
        if (s.userId === userId) userSubs++;
      }
      if (userSubs >= MAX_SUBSCRIBERS_PER_USER) {
        return reply.status(429).send({ code: "TOO_MANY_USER_CONNECTIONS", message: "Too many active stream connections for this user." });
      }

      // Desacopla do Fastify lifecycle para manter conexão viva sem timeout
      reply.hijack();

      const corsOrigin = resolveSseCorsOrigin(request.headers.origin);
      const res = reply.raw;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
        ...(corsOrigin ? { "Access-Control-Allow-Origin": corsOrigin, Vary: "Origin" } : {}),
      });
      res.flushHeaders?.();

      let isCleanedUp = false;
      let pingInterval: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        if (isCleanedUp) return;
        isCleanedUp = true;
        if (pingInterval) clearInterval(pingInterval);
        room.subscribers.delete(subscriber);
      };

      const subscriber: JamSubscriber = {
        userId,
        send: (event: string, data: unknown) => {
          try {
            if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_BUFFER_BYTES) {
              subscriber.close();
              return;
            }
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          } catch {
            subscriber.close();
          }
        },
        close: () => {
          cleanup();
          try {
            res.end();
          } catch {
            // ignore
          }
        },
      };

      room.subscribers.add(subscriber);

      // Envia imediatamente o estado inicial completo
      subscriber.send("init", sanitizeRoom(room));

      if (!isCleanedUp) {
        pingInterval = setInterval(() => {
          try {
            if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_BUFFER_BYTES) {
              subscriber.close();
              return;
            }
            res.write(": ping\n\n");
          } catch {
            cleanup();
          }
        }, 10000);
      }

      request.raw.on("close", () => {
        cleanup();

        // Se não houver outras conexões ativas desse usuário, remove após grace period curto (15s)
        const graceTimer = setTimeout(() => {
          const currentRoom = rooms.get(code);
          if (!currentRoom || currentRoom !== room) return;
          const hasOtherConns = Array.from(currentRoom.subscribers).some((s) => s.userId === userId);
          if (!hasOtherConns && currentRoom.participants.has(userId) && userId !== currentRoom.hostId) {
            currentRoom.participants.delete(userId);
            broadcast(currentRoom, "participant_left", { userId, participants: Array.from(currentRoom.participants.values()) });
          }
        }, 15000);
        graceTimer.unref?.();
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Página web pública de convite (Design premium Glassmorphism com o visual do OFFY)
  app.get("/jam/:code", async (request, reply) => {
    try {
      checkRateLimit(`jam:invite:${request.ip}`, 30);
    } catch (error) {
      return sendError(reply, error);
    }
    const params = request.params as { code?: string };
    const rawCode = (params.code ?? "").toUpperCase().trim();
    const code = /^[A-Z0-9]{6}$/.test(rawCode) ? rawCode : "";
    if (!code) {
      return reply.status(404).type("text/plain").send("Código de Jam inválido.");
    }

    const appDeepLink = `offy://jam?id=${encodeURIComponent(code)}`;
    const hostDisplayName = "Um amigo";
    const currentTrackTitle: string | null = null;
    const currentTrackArtist: string | null = null;
    const safeCode = escapeHtml(code);

    const chars = Array.from({ length: 6 }, (_, i) => escapeHtml(code[i] || ""));

    const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>OFFY • Ouvir Juntos (${safeCode})</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@700;800&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background-color: #08080a;
      color: #f4f4f5;
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 1.5rem;
      position: relative;
      overflow-x: hidden;
    }
    
    /* Ambient Glows estilo OFFY */
    .glow-1 {
      position: absolute;
      width: 480px;
      height: 480px;
      background: radial-gradient(circle, rgba(99, 102, 241, 0.18) 0%, rgba(99, 102, 241, 0) 70%);
      top: -120px;
      left: 50%;
      transform: translateX(-50%);
      filter: blur(80px);
      z-index: 0;
      pointer-events: none;
    }
    .glow-2 {
      position: absolute;
      width: 400px;
      height: 400px;
      background: radial-gradient(circle, rgba(16, 185, 129, 0.12) 0%, rgba(16, 185, 129, 0) 70%);
      bottom: -100px;
      left: 50%;
      transform: translateX(-50%);
      filter: blur(90px);
      z-index: 0;
      pointer-events: none;
    }

    .container {
      position: relative;
      z-index: 10;
      width: 100%;
      max-width: 440px;
      display: flex;
      flex-direction: column;
      align-items: center;
    }

    .logo-container {
      margin-bottom: 1.75rem;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .logo-svg {
      width: 38px;
      height: 38px;
      filter: drop-shadow(0 4px 12px rgba(255, 255, 255, 0.2));
    }
    .brand-name {
      font-size: 1.4rem;
      font-weight: 800;
      letter-spacing: 0.12em;
      color: #ffffff;
    }

    .glass-card {
      background: rgba(20, 20, 25, 0.65);
      backdrop-filter: blur(32px);
      -webkit-backdrop-filter: blur(32px);
      border: 1px solid rgba(255, 255, 255, 0.09);
      border-radius: 28px;
      padding: 2.5rem 2rem;
      width: 100%;
      text-align: center;
      box-shadow: 0 30px 60px rgba(0, 0, 0, 0.6), inset 0 1px 0 rgba(255, 255, 255, 0.1);
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      background: rgba(16, 185, 129, 0.12);
      color: #34d399;
      font-size: 0.75rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 0.4rem 0.9rem;
      border-radius: 9999px;
      border: 1px solid rgba(16, 185, 129, 0.25);
      margin-bottom: 1.5rem;
    }
    .badge-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background-color: #34d399;
      box-shadow: 0 0 10px #34d399;
      animation: pulse 2s infinite;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.85); }
    }

    h1 {
      font-size: 1.75rem;
      font-weight: 800;
      letter-spacing: -0.03em;
      line-height: 1.25;
      margin-bottom: 0.5rem;
      color: #ffffff;
    }

    .subtitle {
      color: #a1a1aa;
      font-size: 0.95rem;
      line-height: 1.5;
      margin-bottom: 1.75rem;
    }
    .host-highlight {
      color: #ffffff;
      font-weight: 600;
    }

    /* Traços e dígitos estilizados idênticos ao app */
    .code-wrapper {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.07);
      border-radius: 20px;
      padding: 1.5rem 1rem;
      margin-bottom: 1.75rem;
    }
    .code-label {
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: #71717a;
      font-weight: 600;
      margin-bottom: 1rem;
    }
    .digits-row {
      display: flex;
      justify-content: center;
      gap: 12px;
    }
    .digit-col {
      display: flex;
      flex-direction: column;
      align-items: center;
      width: 42px;
    }
    .digit-val {
      font-family: 'JetBrains Mono', monospace;
      font-size: 2.2rem;
      font-weight: 800;
      color: #ffffff;
      margin-bottom: 6px;
      line-height: 1;
    }
    .digit-line {
      height: 2.5px;
      width: 100%;
      border-radius: 9999px;
      background: #ffffff;
      box-shadow: 0 0 10px rgba(255, 255, 255, 0.5);
    }

    ${
      currentTrackTitle
        ? `
    .now-playing {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      font-size: 0.85rem;
      color: #cbd5e1;
      margin-bottom: 1.5rem;
      padding: 0.5rem;
      background: rgba(255, 255, 255, 0.04);
      border-radius: 10px;
    }
    `
        : ""
    }

    .btn-primary {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      background: #ffffff;
      color: #09090b;
      font-weight: 700;
      font-size: 1rem;
      padding: 1rem;
      border-radius: 14px;
      text-decoration: none;
      transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
      cursor: pointer;
      border: none;
      box-shadow: 0 4px 20px rgba(255, 255, 255, 0.15);
      margin-bottom: 0.75rem;
    }
    .btn-primary:hover {
      background: #e4e4e7;
      transform: translateY(-2px);
      box-shadow: 0 8px 25px rgba(255, 255, 255, 0.25);
    }
    .btn-primary:active {
      transform: translateY(0);
    }

    .btn-secondary {
      display: block;
      width: 100%;
      background: transparent;
      color: #a1a1aa;
      font-weight: 600;
      font-size: 0.9rem;
      padding: 0.75rem;
      border-radius: 12px;
      text-decoration: none;
      border: 1px solid rgba(255, 255, 255, 0.08);
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .btn-secondary:hover {
      background: rgba(255, 255, 255, 0.05);
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.15);
    }

    .footer {
      margin-top: 2rem;
      color: #52525b;
      font-size: 0.8rem;
    }
  </style>
</head>
<body>
  <div class="glow-1"></div>
  <div class="glow-2"></div>

  <div class="container">
    <div class="logo-container">
      <svg class="logo-svg" viewBox="0 0 593 518" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M 226 19 L 186 52 L 159 98 L 152 125 L 151 156 L 161 199 L 176 197 L 201 183 L 253 116 L 283 102 L 308 104 L 321 112 L 331 124 L 337 138 L 339 162 L 329 194 L 310 216 L 285 226 L 262 225 L 193 209 L 147 208 L 99 219 L 60 241 L 35 265 L 21 285 L 4 330 L 3 379 L 10 405 L 21 428 L 37 450 L 65 475 L 88 488 L 120 498 L 152 499 L 174 494 L 238 458 L 259 452 L 278 452 L 296 457 L 356 495 L 405 513 L 457 513 L 509 494 L 533 477 L 552 458 L 569 434 L 587 387 L 589 342 L 579 303 L 558 267 L 525 237 L 486 219 L 462 214 L 437 214 L 434 225 L 433 254 L 439 278 L 449 295 L 482 330 L 492 359 L 490 376 L 483 391 L 472 404 L 457 413 L 438 417 L 415 414 L 385 401 L 326 366 L 282 356 L 258 358 L 231 366 L 175 399 L 155 407 L 126 404 L 102 382 L 97 366 L 101 338 L 117 316 L 141 301 L 182 294 L 216 300 L 279 319 L 315 320 L 334 316 L 371 297 L 394 275 L 415 245 L 426 221 L 437 177 L 437 130 L 427 91 L 402 50 L 365 19 L 322 3 L 275 2 Z" fill="white" fill-rule="evenodd"/>
      </svg>
      <span class="brand-name">OFFY</span>
    </div>

    <div class="glass-card">
      <div class="badge">
        <span class="badge-dot"></span>
        Sessão em Grupo
      </div>

      <h1>Ouvir Juntos</h1>
      <p class="subtitle">
        <span class="host-highlight">${hostDisplayName}</span> convidou você para ouvir músicas em tempo real.
      </p>

      <div class="code-wrapper">
        <div class="code-label">Código da Jam</div>
        <div class="digits-row">
          ${chars
            .map(
              (c) => `
            <div class="digit-col">
              <span class="digit-val">${c}</span>
              <div class="digit-line"></div>
            </div>
          `,
            )
            .join("")}
        </div>
      </div>

      ${
        currentTrackTitle
          ? `
      <div class="now-playing">
        <span>Tocando agora:</span>
        <strong style="color: #fff;">${currentTrackTitle}</strong>
        ${currentTrackArtist ? `<span>• ${currentTrackArtist}</span>` : ""}
      </div>
      `
          : ""
      }

      <a href="${appDeepLink}" class="btn-primary" id="openBtn">
        Abrir no OFFY
      </a>

      <button type="button" class="btn-secondary" id="copyBtn" onclick="copyCode()" style="margin-bottom: 0.75rem;">
        Copiar Código
      </button>

      <a href="https://github.com/Gebe-0/offy-app/releases/latest" class="btn-secondary" target="_blank" rel="noopener noreferrer">
        Baixar o OFFY para Windows
      </a>
    </div>

    <div class="footer">
      OFFY Music • Sincronização em Tempo Real
    </div>
  </div>

  <script>
    function copyCode() {
      navigator.clipboard.writeText("${safeCode}").then(() => {
        const btn = document.getElementById('copyBtn');
        btn.innerText = 'Código Copiado!';
        setTimeout(() => { btn.innerText = 'Copiar Código'; }, 2000);
      });
    }
  </script>
</body>
</html>`;

    reply.type("text/html; charset=utf-8").send(html);
  });

  // Enviar convite direto da Jam para um amigo
  app.post("/v1/jam/:code/invite", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`jam:invite:${userId}`, 20, 60_000);
      const { code: rawCode } = request.params as { code?: string };
      const code = (rawCode ?? "").toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) {
        throw new ApiError(404, "Sala Jam não encontrada.", "JAM_NOT_FOUND");
      }
      if (!room.participants.has(userId)) {
        throw new ApiError(403, "Você não está nesta Jam.", "NOT_IN_JAM");
      }
      const body = (request.body ?? {}) as { targetUserId?: unknown; userId?: unknown };
      const targetId =
        typeof body.targetUserId === "string" && body.targetUserId.trim()
          ? body.targetUserId.trim()
          : typeof body.userId === "string" && body.userId.trim()
            ? body.userId.trim()
            : "";
      if (!targetId) {
        throw new ApiError(400, "Informe o amigo para convidar.", "INVALID_TARGET");
      }
      if (targetId === userId) {
        throw new ApiError(400, "Você não pode convidar a si mesmo.", "CANNOT_INVITE_SELF");
      }
      if (room.participants.has(targetId)) {
        return reply.send({ ok: true, alreadyInRoom: true });
      }

      const [friendship] = await sql`
        select 1 from friend_requests
        where status = 'accepted'
          and ((requester_id = ${userId} and recipient_id::text = ${targetId})
            or (requester_id::text = ${targetId} and recipient_id = ${userId}))
        limit 1
      `;
      if (!friendship) {
        throw new ApiError(403, "Você só pode convidar amigos.", "NOT_FRIENDS");
      }

      const payload = { code: room.code };
      const [recent] = await sql`
        select id from user_notifications
        where user_id::text = ${targetId}
          and actor_user_id = ${userId}
          and kind = 'jam_invite'
          and read_at is null
          and data->>'code' = ${room.code}
          and created_at > now() - interval '2 minutes'
        limit 1
      `;
      if (recent) {
        await sql`update user_notifications set created_at = now() where id = ${recent.id}`;
      } else {
        await sql`
          insert into user_notifications (user_id, actor_user_id, kind, data)
          values (${targetId}::uuid, ${userId}, 'jam_invite', ${sql.json(payload)})
        `;
      }
      return reply.send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Alias para /v1/jam/:code/invite
  app.get("/v1/jam/:code/invite", async (request, reply) => {
    const params = request.params as { code?: string };
    const rawCode = (params.code ?? "").toUpperCase().trim();
    const code = /^[A-Z0-9]{6}$/.test(rawCode) ? rawCode : "";
    if (!code) {
      return reply.status(404).send({ code: "JAM_NOT_FOUND", message: "Jam not found" });
    }
    return reply.redirect(`/jam/${encodeURIComponent(code)}`);
  });
}
