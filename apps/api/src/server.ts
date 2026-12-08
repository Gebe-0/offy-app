import Fastify from "fastify";
import cors from "@fastify/cors";
import { env } from "./env.js";
import { sql } from "./db.js";
import { checkRateLimit } from "./rateLimit.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerOAuthRoutes } from "./routes/oauth.js";
import { registerProfileRoutes } from "./routes/profiles.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerLibraryRoutes } from "./routes/library.js";
import { registerPlaylistRoutes } from "./routes/playlists.js";
import { registerUserRoutes } from "./routes/users.js";
import { registerHistoryRoutes } from "./routes/history.js";
import { registerLyricsRoutes } from "./routes/lyrics.js";
import { registerRecommendationRoutes } from "./routes/recommendations.js";
import { registerPresenceRoutes } from "./routes/presence.js";
import { registerJamRoutes } from "./routes/jam.js";
import { registerDocsRoutes } from "./routes/docs.js";
import { registerShareRoutes, renderNotFoundHtml, renderShareHtml } from "./routes/share.js";
import { registerBillingRoutes } from "./routes/billing.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { requireUserId } from "./http.js";
import { registerFriendsRoutes } from "./routes/friends.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { sendError } from "./http.js";
import { isUserDisabledCached, markUserDisabled } from "./users.js";

function isTrustedProxyAddress(address: string): boolean {
  const ip = address.startsWith("::ffff:") ? address.slice(7) : address;
  return (
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

function redactUrlSecrets(url: string | undefined): string | undefined {
  if (!url || !url.includes("?")) return url;
  return url.replace(/([?&](?:token|ticket|code|state)=)[^&]+/gi, "$1[REDACTED]");
}

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    serializers: {
      req(request) {
        return {
          method: request.method,
          url: redactUrlSecrets(request.url),
          hostname: request.hostname,
          remoteAddress: request.ip,
        };
      },
    },
  },
  bodyLimit: 1 * 1024 * 1024,
  trustProxy: (address, hop) => hop === 0 && isTrustedProxyAddress(address),
});

// Suporta corpos vazios com content-type: application/json sem erro FST_ERR_CTP_EMPTY_JSON_BODY
app.addContentTypeParser(
  "application/json",
  { parseAs: "string" },
  (_req, body, done) => {
    if (!body || (typeof body === "string" && body.trim().length === 0)) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body as string));
    } catch (err: any) {
      err.statusCode = 400;
      done(err, undefined);
    }
  },
);

export const allowedOrigins: Array<string | RegExp> =
  env.corsOrigin === "*"
    ? [
        ...(!env.isProduction ? [/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/] : []),
        /^https:\/\/([a-z0-9-]+\.)*offy\.app$/,
        /^https:\/\/([a-z0-9-]+\.)*cloudfy\.shop$/,
        "https://offy-site.vercel.app",
        "https://offy-sitee.vercel.app",
      ]
    : env.corsOrigin.split(",").map((o) => o.trim()).filter(Boolean);

await app.register(cors, {
  origin: allowedOrigins,
  credentials: true,
  exposedHeaders: ["etag", "x-request-id"],
});

const MIN_CLIENT_VERSION = (process.env.MIN_CLIENT_VERSION ?? "").trim();

function isVersionOlder(current: string, min: string): boolean {
  const clean = (v: string) =>
    v
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = clean(current);
  const b = clean(min);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av < bv) return true;
    if (av > bv) return false;
  }
  return false;
}

const lastSeenClientVersion = new Map<string, string>();

// Carrega usuários desativados em memória no boot para bloqueio imediato de JWTs ativos
try {
  const disabledRows = await sql`select id from users where is_disabled = true`;
  for (const r of disabledRows) {
    markUserDisabled(String(r.id), true);
  }
} catch {
  // Coluna ainda não migrada em ambiente antigo; ignorar no boot
}

app.addHook("onRequest", async (request, reply) => {
  if (request.url.startsWith("/v1/")) {
    const pathCheck = request.url.split("?")[0];
    let uid: string | null = null;
    try {
      uid = requireUserId(request);
    } catch {
      uid = null;
    }
    if (uid && !pathCheck.startsWith("/v1/admin/") && isUserDisabledCached(uid)) {
      return reply.status(403).send({
        code: "ACCOUNT_DISABLED",
        message: "Esta conta foi desativada.",
      });
    }
    const rawVer = request.headers["x-client-version"];
    const ver = (Array.isArray(rawVer) ? rawVer[0] : (rawVer ?? "")).trim().slice(0, 32);
    if (ver) {
      if (uid && lastSeenClientVersion.get(uid) !== ver) {
        if (lastSeenClientVersion.size >= 10_000) {
          const oldest = lastSeenClientVersion.keys().next().value;
          if (oldest !== undefined) lastSeenClientVersion.delete(oldest);
        }
        lastSeenClientVersion.set(uid, ver);
        void sql`update users set last_client_version = ${ver} where id = ${uid}`.catch(() => undefined);
      }
    }
  }
  if (!MIN_CLIENT_VERSION || !request.url.startsWith("/v1/")) return;
  const pathOnly = request.url.split("?")[0];
  // Libera auth, sessão e billing para que versões antigas consigam logar e receber o modal obrigatório de update
  if (
    pathOnly.startsWith("/v1/auth/") ||
    pathOnly === "/v1/me" ||
    pathOnly.startsWith("/v1/media/upload/") ||
    pathOnly.startsWith("/v1/billing/") ||
    pathOnly.startsWith("/v1/admin/") ||
    /^\/v1\/jam\/[^/]+\/events$/.test(pathOnly)
  ) {
    return;
  }
  const clientVer = String(request.headers["x-client-version"] ?? "").trim();
  if (!clientVer || isVersionOlder(clientVer, MIN_CLIENT_VERSION)) {
    const msg = "Baixe a nova versão do OFFY e tente novamente.";
    return reply.status(426).send({
      code: "UPDATE_REQUIRED",
      minVersion: MIN_CLIENT_VERSION,
      downloadUrl: "https://api.cloudfy.shop/download/windows",
      message: msg,
    });
  }
});

app.addHook("onSend", async (_request, reply, payload) => {
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("X-Frame-Options", "DENY");
  reply.header("Referrer-Policy", "no-referrer");
  return payload;
});

app.get("/health", async () => {
  const started = Date.now();
  await sql`select 1`;
  return { ok: true, dbMs: Date.now() - started };
});

app.post("/v1/telemetry/ingest", async (_request, reply) => {
  return reply.status(204).send();
});

app.post("/v1/telemetry/client-error", async (request, reply) => {
  checkRateLimit(`telemetry:${request.ip}`, 20, 60_000);
  request.log.warn({ clientError: request.body }, "client error reported");
  return reply.status(204).send();
});

app.get("/", async (request, reply) => {
  const accept = request.headers.accept ?? "";
  if (accept.includes("text/html")) {
    reply.type("text/html; charset=utf-8");
    return reply.send(
      renderShareHtml("home", "", {
        title: "OFFY Music Player",
        subtitle: "Ouça suas músicas favoritas sem limites e com alta fidelidade.",
        badge: "OFFY APP",
      }),
    );
  }
  return { ok: true, name: "offy-api", version: "1.1.5" };
});

let cachedWindowsInstaller: { url: string; fetchedAt: number } | null = null;

async function resolveLatestWindowsInstaller(): Promise<string> {
  if (cachedWindowsInstaller && Date.now() - cachedWindowsInstaller.fetchedAt < 60_000) {
    return cachedWindowsInstaller.url;
  }
  const res = await fetch(`${env.publicApiUrl}/releases/latest.yml`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`latest.yml returned ${res.status}`);
  }
  const yml = await res.text();
  const match = yml.match(/^path:\s*([^\r\n]+)/m) ?? yml.match(/^\s*-\s*url:\s*([^\r\n]+)/m);
  const fileName = match?.[1]?.trim().replace(/^["']|["']$/g, "");
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) {
    throw new Error("invalid path in latest.yml");
  }
  const url = `${env.publicApiUrl}/releases/${encodeURIComponent(fileName)}`;
  cachedWindowsInstaller = { url, fetchedAt: Date.now() };
  return url;
}

const redirectWindowsDownload = async (_request: any, reply: any) => {
  try {
    const targetUrl = await resolveLatestWindowsInstaller();
    reply.header("Cache-Control", "no-store");
    return reply.redirect(targetUrl, 302);
  } catch {
    return reply.status(503).send({
      code: "DOWNLOAD_UNAVAILABLE",
      message: "Instalador temporariamente indisponível. Tente novamente em instantes.",
    });
  }
};

app.get("/download/windows", redirectWindowsDownload);
app.get("/download", redirectWindowsDownload);

await app.register(registerAuthRoutes);
await app.register(registerCatalogRoutes);
await app.register(registerLibraryRoutes);
await app.register(registerPlaylistRoutes);
await app.register(registerUserRoutes);
await app.register(registerOAuthRoutes);
await app.register(registerProfileRoutes);
await app.register(registerFriendsRoutes);
await app.register(registerNotificationRoutes);
await app.register(registerHistoryRoutes);
await app.register(registerLyricsRoutes);
await app.register(registerRecommendationRoutes);
await app.register(registerPresenceRoutes);
await app.register(registerJamRoutes);
await app.register(registerDocsRoutes);
await app.register(registerShareRoutes);
await app.register(registerBillingRoutes);
await app.register(registerAdminRoutes);

// Paywall global: exige assinatura ativa (ou admin/vitalício) nas rotas de uso do app
app.addHook("preHandler", async (request, reply) => {
  if (!request.url.startsWith("/v1/")) return;
  const url = request.url.split("?")[0];
  if (
    url.startsWith("/v1/auth/") ||
    url.startsWith("/v1/billing/") ||
    url.startsWith("/v1/admin/") ||
    url.startsWith("/v1/telemetry/") ||
    url.startsWith("/v1/me/connections") ||
    url.startsWith("/v1/me/sessions") ||
    url === "/v1/me"
  ) {
    return;
  }
  let userId: string | null = null;
  try {
    userId = requireUserId(request);
  } catch {
    return;
  }
  const [u] = await sql`
    select role, subscription_lifetime, subscription_expires_at
    from users where id = ${userId} limit 1
  `;
  if (!u) {
    return reply.status(401).send({ code: "UNAUTHORIZED", message: "UNAUTHORIZED" });
  }
  const active =
    u.role === "admin" ||
    Boolean(u.subscription_lifetime) ||
    (u.subscription_expires_at !== null &&
      new Date(u.subscription_expires_at).getTime() > Date.now());
  if (!active) {
    return reply.status(402).send({
      code: "SUBSCRIPTION_REQUIRED",
      message: "Assinatura ativa necessária para usar o OFFY.",
    });
  }
});

app.setErrorHandler((error, request, reply) => {
  request.log.error({ err: error }, "request failed");
  if (reply.sent) return;
  sendError(reply, error);
});

app.setNotFoundHandler((request, reply) => {
  const accept = request.headers.accept ?? "";
  const isHtml = accept.includes("text/html");
  const isApiRoute =
    request.url.startsWith("/v1/") || request.url.startsWith("/health");

  if (isHtml || (!isApiRoute && request.method === "GET")) {
    reply.status(404).type("text/html; charset=utf-8");
    return reply.send(renderNotFoundHtml());
  }

  reply.status(404);
  return reply.send({ code: "NOT_FOUND", message: "route not found" });
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await sql.end({ timeout: 5 }).catch(() => undefined);
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ port: env.port, host: env.host });
  app.log.info(`offy api on http://${env.host}:${env.port}`);
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
