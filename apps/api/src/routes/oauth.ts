import crypto from "node:crypto";
import type postgres from "postgres";
import type { FastifyInstance } from "fastify";
import type { AuthTokens } from "@offy/contracts";
import { sql, type Sql } from "../db.js";
import { env } from "../env.js";
import { claimTrialIfEligible, extractDeviceFingerprint } from "../trial.js";
import {
  accessTokenExpiry,
  hashPassword,
  hashRefreshToken,
  newRefreshToken,
  refreshExpiry,
  signAccessToken,
  verifyPassword,
} from "../auth.js";
import { ApiError, requireUserId, sendError } from "../http.js";
import { checkRateLimit } from "../rateLimit.js";
import { EMAIL_PATTERN, accountUser, isAllowedEmailDomain } from "../users.js";

type OAuthProvider = "google" | "discord";

interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
}

interface ProviderProfile {
  providerUserId: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  avatarUrl: string | null;
}

const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const HEX_64_RE = /^[a-f0-9]{64}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OAUTH_USER_AGENT = "OFFY-API/1.0 (+https://api.cloudfy.shop)";
const OAUTH_FETCH_TIMEOUT_MS = 10_000;

class OAuthProviderError extends Error {
  readonly provider: OAuthProvider;
  readonly stage: "token" | "userinfo";
  readonly httpStatus: number;
  readonly oauthError: string | null;
  readonly oauthErrorDescription: string | null;

  constructor(opts: {
    provider: OAuthProvider;
    stage: "token" | "userinfo";
    httpStatus: number;
    oauthError?: string | null;
    oauthErrorDescription?: string | null;
    message: string;
  }) {
    super(opts.message);
    this.name = "OAuthProviderError";
    this.provider = opts.provider;
    this.stage = opts.stage;
    this.httpStatus = opts.httpStatus;
    this.oauthError = opts.oauthError ?? null;
    this.oauthErrorDescription = opts.oauthErrorDescription ?? null;
  }
}

async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  let lastRes: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    });
    if (res.status !== 429 && res.status < 500) return res;
    lastRes = res;
    if (attempt === 0) {
      const retryAfterSec = Number(res.headers.get("retry-after"));
      const delayMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(3_000, Math.round(retryAfterSec * 1_000))
          : 500;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return lastRes!;
}

async function readProviderErrorBody(res: Response): Promise<{
  oauthError: string | null;
  oauthErrorDescription: string | null;
}> {
  try {
    const raw = (await res.text()).slice(0, 512);
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return {
        oauthError: typeof parsed.error === "string" ? parsed.error.slice(0, 120) : null,
        oauthErrorDescription:
          typeof parsed.error_description === "string"
            ? parsed.error_description.slice(0, 200)
            : typeof parsed.message === "string"
              ? parsed.message.slice(0, 200)
              : null,
      };
    } catch {
      return {
        oauthError: null,
        oauthErrorDescription: raw.replace(/\s+/g, " ").trim().slice(0, 200) || null,
      };
    }
  } catch {
    return { oauthError: null, oauthErrorDescription: null };
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isPgUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { code?: string }).code === "23505");
}

function parseProvider(raw: unknown): OAuthProvider {
  if (raw === "google" || raw === "discord") return raw;
  throw new ApiError(400, "UNSUPPORTED_PROVIDER", "UNSUPPORTED_PROVIDER");
}

function getProviderConfig(provider: OAuthProvider): ProviderConfig | null {
  if (provider === "google") {
    if (!env.googleClientId || !env.googleClientSecret) return null;
    return {
      clientId: env.googleClientId,
      clientSecret: env.googleClientSecret,
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scope: "openid email profile",
    };
  }
  if (!env.discordClientId || !env.discordClientSecret) return null;
  return {
    clientId: env.discordClientId,
    clientSecret: env.discordClientSecret,
    authorizeUrl: "https://discord.com/api/oauth2/authorize",
    tokenUrl: "https://discord.com/api/v10/oauth2/token",
    scope: "identify email",
  };
}

function callbackUrl(provider: OAuthProvider): string {
  return `${env.publicApiUrl}/v1/auth/oauth/${provider}/callback`;
}

function buildAuthorizeUrl(provider: OAuthProvider, cfg: ProviderConfig, state: string): string {
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: callbackUrl(provider),
    response_type: "code",
    scope: cfg.scope,
    state,
  });
  if (provider === "google") {
    params.set("access_type", "online");
    params.set("prompt", "select_account");
  }
  return `${cfg.authorizeUrl}?${params.toString()}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function verifySecret(secret: string, expectedHash: string | null): boolean {
  if (!secret || !expectedHash) return false;
  const actual = Buffer.from(sha256Hex(secret), "utf8");
  const expected = Buffer.from(expectedHash.toLowerCase(), "utf8");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

async function exchangeCodeForProfile(
  provider: OAuthProvider,
  cfg: ProviderConfig,
  code: string,
): Promise<ProviderProfile> {
  const body = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: "authorization_code",
    code,
    redirect_uri: callbackUrl(provider),
  });

  const tokenRes = await fetchWithRetry(cfg.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      "user-agent": OAUTH_USER_AGENT,
    },
    body: body.toString(),
  });
  if (!tokenRes.ok) {
    const details = await readProviderErrorBody(tokenRes);
    throw new OAuthProviderError({
      provider,
      stage: "token",
      httpStatus: tokenRes.status,
      ...details,
      message: `oauth token exchange failed (${tokenRes.status})${details.oauthError ? `: ${details.oauthError}` : ""}`,
    });
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  if (!tokenJson.access_token) {
    throw new OAuthProviderError({
      provider,
      stage: "token",
      httpStatus: tokenRes.status,
      message: "missing access_token from provider",
    });
  }

  if (provider === "google") {
    const profileRes = await fetchWithRetry("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: {
        authorization: `Bearer ${tokenJson.access_token}`,
        accept: "application/json",
        "user-agent": OAUTH_USER_AGENT,
      },
    });
    if (!profileRes.ok) {
      const details = await readProviderErrorBody(profileRes);
      throw new OAuthProviderError({
        provider,
        stage: "userinfo",
        httpStatus: profileRes.status,
        ...details,
        message: `google userinfo failed (${profileRes.status})`,
      });
    }
    const data = (await profileRes.json()) as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
    };
    if (!data.sub) throw new Error("google userinfo missing sub");
    return {
      providerUserId: String(data.sub),
      email: data.email ? data.email.trim().toLowerCase() : null,
      emailVerified: Boolean(data.email_verified),
      displayName: data.name ? data.name.trim().slice(0, 64) : null,
      avatarUrl: data.picture ?? null,
    };
  }

  const profileRes = await fetchWithRetry("https://discord.com/api/v10/users/@me", {
    headers: {
      authorization: `Bearer ${tokenJson.access_token}`,
      accept: "application/json",
      "user-agent": OAUTH_USER_AGENT,
    },
  });
  if (!profileRes.ok) {
    const details = await readProviderErrorBody(profileRes);
    throw new OAuthProviderError({
      provider,
      stage: "userinfo",
      httpStatus: profileRes.status,
      ...details,
      message: `discord userinfo failed (${profileRes.status})`,
    });
  }
  const data = (await profileRes.json()) as {
    id?: string;
    email?: string | null;
    verified?: boolean;
    global_name?: string | null;
    username?: string;
    avatar?: string | null;
  };
  if (!data.id) throw new Error("discord userinfo missing id");
  const avatarUrl = data.avatar
    ? `https://cdn.discordapp.com/avatars/${data.id}/${data.avatar}.webp?size=256`
    : null;
  const displayName = (data.global_name || data.username || "").trim().slice(0, 64) || null;
  return {
    providerUserId: String(data.id),
    email: data.email ? data.email.trim().toLowerCase() : null,
    emailVerified: Boolean(data.verified),
    displayName,
    avatarUrl,
  };
}

function normalizeProviderEmail(email: unknown): string | null {
  return typeof email === "string" ? email.trim().toLowerCase() : null;
}

function isVerifiedProviderEmail(attempt: { provider_email?: unknown; provider_email_verified?: unknown }, email: unknown): boolean {
  return Boolean(email && attempt.provider_email_verified === true &&
    normalizeProviderEmail(attempt.provider_email) === email);
}

async function issueTokens(tx: postgres.TransactionSql, row: any): Promise<AuthTokens> {
  if (row?.is_disabled) {
    throw new ApiError(403, "Esta conta foi desativada.", "ACCOUNT_DISABLED");
  }
  const refresh = newRefreshToken();
  const [createdSession] = await tx`
    insert into refresh_tokens (user_id, token_hash, expires_at)
    values (${row.id}, ${hashRefreshToken(refresh)}, ${refreshExpiry()})
    returning id
  `;
  const sessionId = createdSession ? String(createdSession.id) : undefined;
  await tx`
    update refresh_tokens set revoked_at = now()
    where user_id = ${row.id} and revoked_at is null
      and id not in (
        select id from refresh_tokens
        where user_id = ${row.id} and revoked_at is null
        order by created_at desc
        limit 2
      )
  `;
  return {
    accessToken: signAccessToken(String(row.id), sessionId),
    refreshToken: refresh,
    accessTokenExpiresAt: accessTokenExpiry(),
    user: accountUser(row),
  };
}

async function generateUniqueUsername(tx: postgres.TransactionSql, seed: string): Promise<string> {
  const cleaned = seed
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 22);
  const base = cleaned.length >= 3 ? cleaned : `user_${crypto.randomBytes(3).toString("hex")}`;
  for (let i = 0; i < 8; i++) {
    const candidate = i === 0 ? base : `${base.slice(0, 19)}_${crypto.randomBytes(2).toString("hex")}`;
    const exists = await tx`select 1 from users where lower(username) = ${candidate} limit 1`;
    if (!exists[0]) return candidate;
  }
  return `user_${crypto.randomBytes(5).toString("hex")}`;
}

async function createOAuthUser(
  tx: postgres.TransactionSql,
  email: string,
  provider: OAuthProvider,
  profile: {
    providerUserId: string;
    displayName: string | null;
    avatarUrl: string | null;
    providerEmail: string | null;
  },
  trialContext?: { deviceFingerprint: string | null; ip?: string | null },
): Promise<any> {
  const username = await generateUniqueUsername(
    tx,
    profile.displayName || email.split("@")[0] || "offy",
  );
  const displayName = (profile.displayName || username).slice(0, 64);
  const randomPasswordHash = await hashPassword(crypto.randomBytes(32).toString("hex"));

  const inserted = await tx`
    insert into users (email, password_hash, username, display_name, avatar_url, has_password, discord_handle)
    values (
      ${email},
      ${randomPasswordHash},
      ${username},
      ${displayName},
      ${profile.avatarUrl},
      false,
      ${provider === "discord" ? (profile.displayName || profile.providerUserId) : null}
    )
    returning *
  `;
  const user = inserted[0];
  await tx`
    insert into user_oauth_connections (
      user_id, provider, provider_user_id, email, display_name, avatar_url
    )
    values (
      ${user.id}, ${provider}, ${profile.providerUserId}, ${profile.providerEmail}, ${profile.displayName}, ${profile.avatarUrl}
    )
  `;
  if (trialContext) {
    const trial = await claimTrialIfEligible(
      {
        userId: user.id,
        deviceFingerprint: trialContext.deviceFingerprint,
        ip: trialContext.ip,
        oauthSubject: { provider, providerUserId: profile.providerUserId },
      },
      tx as unknown as Sql,
    );
    if (trial.granted) {
      user.subscription_expires_at = trial.expiresAt;
    }
  }
  return user;
}

function renderCallbackHtml(
  ok: boolean,
  message: string,
  mode: "sign_in" | "connect" | "generic" = "generic",
): string {
  const title =
    mode === "connect"
      ? ok
        ? "Conta conectada"
        : "Não foi possível conectar sua conta"
      : mode === "sign_in"
        ? ok
          ? "Login concluído"
          : "Não foi possível concluir o login"
        : ok
          ? "Autenticação concluída"
          : "Não foi possível concluir a autenticação";
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>OFFY — ${safeTitle}</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0a0c;color:#f4f4f6;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
    .card{max-width:420px;padding:28px 32px;border-radius:16px;background:#141418;border:1px solid rgba(255,255,255,.08);text-align:center}
    h1{margin:0 0 10px;font-size:20px;font-weight:600}
    p{margin:0;font-size:14px;line-height:1.5;color:#a1a1aa}
  </style>
</head>
<body>
  <div class="card">
    <h1>${safeTitle}</h1>
    <p>${safeMessage}</p>
  </div>
</body>
</html>`;
}

export async function registerOAuthRoutes(app: FastifyInstance): Promise<void> {
  // 1. Start OAuth sign-in from LoginPage
  app.post("/v1/auth/oauth/:provider", async (request, reply) => {
    try {
      checkRateLimit(`oauth:start:${request.ip}`, 20);
      const { provider: rawProvider } = request.params as { provider?: string };
      const provider = parseProvider(rawProvider);
      const cfg = getProviderConfig(provider);
      if (!cfg) {
        throw new ApiError(503, "PROVIDER_NOT_CONFIGURED", "PROVIDER_NOT_CONFIGURED");
      }

      const body = (request.body ?? {}) as { secretHash?: unknown };
      const secretHash = typeof body.secretHash === "string" ? body.secretHash.trim().toLowerCase() : "";
      if (!HEX_64_RE.test(secretHash)) {
        throw new ApiError(400, "INVALID_SECRET_HASH", "INVALID_SECRET_HASH");
      }

      const expiresAt = new Date(Date.now() + ATTEMPT_TTL_MS).toISOString();
      const inserted = await sql`
        insert into oauth_login_attempts (provider, mode, secret_hash, status, expires_at)
        values (${provider}, 'sign_in', ${secretHash}, 'pending', ${expiresAt})
        returning id
      `;
      const attemptId = String(inserted[0].id);
      return reply.send({
        attemptId,
        authorizeUrl: buildAuthorizeUrl(provider, cfg, attemptId),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // 2. OAuth provider callback (browser redirect)
  app.get("/v1/auth/oauth/:provider/callback", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const { provider: rawProvider } = request.params as { provider?: string };
    const query = (request.query ?? {}) as {
      code?: string;
      state?: string;
      error?: string;
    };

    const attemptId = typeof query.state === "string" ? query.state.trim() : "";
    if (!attemptId || !UUID_RE.test(attemptId)) {
      return reply
        .type("text/html; charset=utf-8")
        .status(400)
        .send(renderCallbackHtml(false, "Parâmetro de estado inválido ou ausente. Volte ao OFFY e tente novamente.", "generic"));
    }

    let provider: OAuthProvider;
    try {
      provider = parseProvider(rawProvider);
    } catch {
      return reply
        .type("text/html; charset=utf-8")
        .status(400)
        .send(renderCallbackHtml(false, "Provedor OAuth não suportado.", "generic"));
    }

    const cfg = getProviderConfig(provider);
    if (!cfg) {
      return reply
        .type("text/html; charset=utf-8")
        .status(503)
        .send(renderCallbackHtml(false, "Este provedor ainda não está configurado no servidor.", "generic"));
    }

    const rows = await sql`
      select * from oauth_login_attempts
      where id = ${attemptId} and provider = ${provider}
      limit 1
    `;
    const attempt = rows[0];
    const mode: "sign_in" | "connect" = attempt?.mode === "connect" ? "connect" : "sign_in";
    if (!attempt || attempt.status !== "pending" || new Date(attempt.expires_at).getTime() < Date.now()) {
      return reply
        .type("text/html; charset=utf-8")
        .status(400)
        .send(renderCallbackHtml(false, "Esta tentativa expirou ou já foi utilizada. Volte ao OFFY e tente novamente.", mode));
    }

    if (query.error || !query.code) {
      await sql`
        update oauth_login_attempts
        set status = 'failed', reason = ${query.error === "access_denied" ? "cancelled" : "failed"}
        where id = ${attemptId} and status = 'pending'
      `;
      return reply
        .type("text/html; charset=utf-8")
        .send(renderCallbackHtml(false, "Autenticação cancelada. Você já pode fechar esta aba.", mode));
    }

    const providerLabel = provider === "discord" ? "Discord" : "Google";
    try {
      const profile = await exchangeCodeForProfile(provider, cfg, query.code);

      const linked = await sql.begin(async (tx) => {
        const [pending] = await tx`
          select id from oauth_login_attempts
          where id = ${attemptId} and status = 'pending' and expires_at > now()
          for update
        `;
        if (!pending) throw new ApiError(409, "ATTEMPT_FINISHED", "ATTEMPT_FINISHED");
        if (attempt.mode === "connect" && attempt.user_id) {
          // Lock users before user_oauth_connections to match DELETE lock order (prevents 40P01 deadlock)
          await tx`select id from users where id = ${attempt.user_id} for update`;
          const [existingOwner] = await tx`
            select user_id from user_oauth_connections
            where provider = ${provider} and provider_user_id = ${profile.providerUserId}
            for update
          `;
          if (existingOwner && String(existingOwner.user_id) !== String(attempt.user_id)) {
            throw new ApiError(409, "PROVIDER_ACCOUNT_TAKEN", "PROVIDER_ACCOUNT_TAKEN");
          }
          await tx`
            insert into user_oauth_connections (
              user_id, provider, provider_user_id, email, display_name, avatar_url
            )
            values (
              ${attempt.user_id}, ${provider}, ${profile.providerUserId},
              ${profile.email}, ${profile.displayName}, ${profile.avatarUrl}
            )
            on conflict (user_id, provider) do update
              set provider_user_id = excluded.provider_user_id,
                  email = excluded.email,
                  display_name = excluded.display_name,
                  avatar_url = excluded.avatar_url
          `;
          if (provider === "discord") {
            const handle = profile.displayName || profile.providerUserId;
            await tx`
              update users
              set discord_handle = ${handle}
              where id = ${attempt.user_id}
            `;
          }
          await tx`
            update oauth_login_attempts
            set status = 'linked',
                provider_user_id = ${profile.providerUserId},
                provider_email = ${profile.email},
                provider_email_verified = ${profile.emailVerified},
                provider_display_name = ${profile.displayName},
                provider_avatar_url = ${profile.avatarUrl}
            where id = ${attemptId}
          `;
          return true;
        }

        await tx`
          update oauth_login_attempts
          set status = 'ready',
              provider_user_id = ${profile.providerUserId},
              provider_email = ${profile.email},
              provider_email_verified = ${profile.emailVerified},
              provider_display_name = ${profile.displayName},
              provider_avatar_url = ${profile.avatarUrl}
          where id = ${attemptId}
        `;
        return false;
      });
      if (linked) {
        return reply
          .type("text/html; charset=utf-8")
          .send(renderCallbackHtml(true, `Sua conta do ${providerLabel} foi conectada! Pode fechar esta aba e voltar para o OFFY.`, "connect"));
      }
      return reply
        .type("text/html; charset=utf-8")
        .send(renderCallbackHtml(true, "Autenticação concluída! Você já pode fechar esta aba e voltar para o OFFY.", "sign_in"));
    } catch (err) {
      if (err instanceof ApiError && err.code === "PROVIDER_ACCOUNT_TAKEN") {
        await sql`
          update oauth_login_attempts
          set status = 'failed', reason = 'already_linked'
          where id = ${attemptId} and status = 'pending'
        `;
        request.log.warn({ provider, mode, attemptId }, "oauth connect rejected: provider account already linked to another user");
        return reply
          .type("text/html; charset=utf-8")
          .status(409)
          .send(renderCallbackHtml(false, `Esta conta do ${providerLabel} já está conectada a outra conta OFFY. Desconecte-a da outra conta primeiro ou use outra conta do ${providerLabel}.`, mode));
      }
      if (err instanceof ApiError && err.code === "ATTEMPT_FINISHED") {
        return reply
          .type("text/html; charset=utf-8")
          .status(400)
          .send(renderCallbackHtml(false, "Esta tentativa já foi concluída ou expirou. Volte ao OFFY.", mode));
      }

      const pgCode = err && typeof err === "object" ? (err as { code?: string }).code : undefined;
      if (err instanceof OAuthProviderError) {
        request.log.error(
          {
            provider: err.provider,
            mode,
            attemptId,
            stage: err.stage,
            httpStatus: err.httpStatus,
            oauthError: err.oauthError,
            oauthErrorDescription: err.oauthErrorDescription,
          },
          "oauth provider callback failed",
        );
      } else {
        request.log.error(
          {
            provider,
            mode,
            attemptId,
            pgCode,
            errMessage: err instanceof Error ? err.message : String(err),
          },
          "oauth callback failed",
        );
      }

      await sql`
        update oauth_login_attempts
        set status = 'failed', reason = 'failed'
        where id = ${attemptId} and status = 'pending'
      `;
      return reply
        .type("text/html; charset=utf-8")
        .status(500)
        .send(renderCallbackHtml(false, `Erro ao validar sua conta com o ${providerLabel}. Tente novamente no OFFY.`, mode));
    }
  });

  // 3. Poll / claim OAuth sign-in attempt
  app.post("/v1/auth/oauth/attempts/:attemptId", async (request, reply) => {
    try {
      checkRateLimit(`oauth:claim:${request.ip}`, 120);
      const { attemptId } = request.params as { attemptId?: string };
      if (!attemptId || !UUID_RE.test(attemptId)) {
        throw new ApiError(404, "ATTEMPT_NOT_FOUND", "ATTEMPT_NOT_FOUND");
      }
      const body = (request.body ?? {}) as { secret?: unknown };
      const secret = typeof body.secret === "string" ? body.secret : "";

      return reply.send(await sql.begin(async (tx) => {
        const rows = await tx`select * from oauth_login_attempts where id = ${attemptId} for update`;
        const attempt = rows[0];
        if (!attempt || attempt.mode !== "sign_in" || !verifySecret(secret, attempt.secret_hash)) {
          throw new ApiError(404, "ATTEMPT_NOT_FOUND", "ATTEMPT_NOT_FOUND");
        }
        if (new Date(attempt.expires_at).getTime() < Date.now()) {
          return ({ status: "failed", reason: "expired" });
        }
        if (attempt.status === "pending") {
          return ({ status: "pending" });
        }
        if (attempt.status === "failed") {
          return ({ status: "failed", reason: attempt.reason || "failed" });
        }
        if (attempt.status === "consumed") {
          return ({ status: "failed", reason: "expired" });
        }

        // Already connected to an OFFY user?
        const connRows = await tx`
          select u.*, true as has_oauth_connection from user_oauth_connections c
          join users u on u.id = c.user_id
          where c.provider = ${attempt.provider}
            and c.provider_user_id = ${attempt.provider_user_id}
          limit 1
        `;
        if (connRows[0]) {
          await tx`update oauth_login_attempts set status = 'consumed' where id = ${attemptId}`;
          if (
            !connRows[0].subscription_lifetime &&
            connRows[0].role !== "admin" &&
            !connRows[0].subscription_expires_at
          ) {
            const trial = await claimTrialIfEligible(
              {
                userId: connRows[0].id,
                deviceFingerprint: extractDeviceFingerprint(request.headers),
                ip: request.ip,
                oauthSubject: {
                  provider: String(attempt.provider),
                  providerUserId: String(attempt.provider_user_id),
                },
              },
              tx as unknown as Sql,
            );
            if (trial.granted) {
              connRows[0].subscription_expires_at = trial.expiresAt;
            }
          }
          return ({
            status: "signed_in",
            tokens: await issueTokens(tx, connRows[0]),
          });
        }

        const email = attempt.requested_email ?? normalizeProviderEmail(attempt.provider_email);
        if (!email) {
          return ({
            status: "email_required",
            emailHint: null,
          });
        }

        // Existing OFFY account with same email?
        const existingUsers = await tx`
          select u.*, exists(select 1 from user_oauth_connections c where c.user_id = u.id) as has_oauth_connection
          from users u where lower(email) = ${email} limit 1
        `;
        if (existingUsers[0]) {
          return ({
            status: "link_required",
            link: {
              email,
              hasPassword: accountUser(existingUsers[0]).hasPassword,
              canTakeOver: isVerifiedProviderEmail(attempt, email),
            },
          });
        }

        // New user: create account & link automatically
        if (!isVerifiedProviderEmail(attempt, email)) return { status: "email_required", emailHint: email };
        const created = await createOAuthUser(
          tx,
          email,
          attempt.provider as OAuthProvider,
          {
            providerUserId: String(attempt.provider_user_id),
            displayName: attempt.provider_display_name ?? null,
            avatarUrl: attempt.provider_avatar_url ?? null,
            providerEmail: normalizeProviderEmail(attempt.provider_email),
          },
          {
            deviceFingerprint: extractDeviceFingerprint(request.headers),
            ip: request.ip,
          },
        );
        await tx`update oauth_login_attempts set status = 'consumed' where id = ${attemptId}`;
        return ({
          status: "signed_in",
          tokens: await issueTokens(tx, created),
        });
      }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // 4. Link OAuth attempt to existing account (with password or verified email takeover)
  app.post("/v1/auth/oauth/attempts/:attemptId/connection", async (request, reply) => {
    try {
      checkRateLimit(`oauth:connect:${request.ip}`, 15);
      const { attemptId } = request.params as { attemptId?: string };
      if (!attemptId || !UUID_RE.test(attemptId)) {
        throw new ApiError(404, "ATTEMPT_NOT_FOUND", "ATTEMPT_NOT_FOUND");
      }
      const body = (request.body ?? {}) as {
        secret?: unknown;
        password?: unknown;
        takeOver?: unknown;
      };
      const secret = typeof body.secret === "string" ? body.secret : "";

      return reply.send(await sql.begin(async (tx) => {
        const rows = await tx`select * from oauth_login_attempts where id = ${attemptId} for update`;
        const attempt = rows[0];
        if (
          !attempt ||
          attempt.mode !== "sign_in" ||
          attempt.status !== "ready" ||
          new Date(attempt.expires_at).getTime() < Date.now() ||
          !verifySecret(secret, attempt.secret_hash)
        ) {
          throw new ApiError(404, "ATTEMPT_NOT_FOUND", "ATTEMPT_NOT_FOUND");
        }

        const email = attempt.requested_email ?? normalizeProviderEmail(attempt.provider_email);
        const userRows = await tx`select u.*, exists(select 1 from user_oauth_connections c where c.user_id = u.id) as has_oauth_connection
          from users u where lower(email) = ${email} limit 1`;
        const user = userRows[0];
        if (!user) throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");

        if (body.takeOver === true) {
          if (!isVerifiedProviderEmail(attempt, email)) {
            throw new ApiError(403, "EMAIL_NOT_VERIFIED", "EMAIL_NOT_VERIFIED");
          }
          // Lock user row and wipe previous credentials/sessions/other OAuth links
          await tx`select id from users where id = ${user.id} for update`;
          const replacementHash = await hashPassword(crypto.randomBytes(32).toString("hex"));
          await tx`
            update users
            set password_hash = ${replacementHash},
                has_password = false,
                password_changed_at = now(),
                discord_handle = case when ${attempt.provider} = 'discord' then discord_handle else null end
            where id = ${user.id}
          `;
          await tx`update refresh_tokens set revoked_at = now() where user_id = ${user.id} and revoked_at is null`;
          await tx`delete from user_oauth_connections where user_id = ${user.id} and provider <> ${attempt.provider}`;
          user.has_password = false;
        } else {
          const password = typeof body.password === "string" ? body.password : "";
          const ok = user.has_password !== false && await verifyPassword(password, user.password_hash);
          if (!ok) throw new ApiError(401, "INVALID_CREDENTIALS", "INVALID_CREDENTIALS");
        }

        const [existingOwner] = await tx`
          select user_id from user_oauth_connections
          where provider = ${attempt.provider} and provider_user_id = ${attempt.provider_user_id}
          for update
        `;
        if (existingOwner && String(existingOwner.user_id) !== String(user.id)) {
          throw new ApiError(409, "PROVIDER_ACCOUNT_TAKEN", "PROVIDER_ACCOUNT_TAKEN");
        }

        await tx`
          insert into user_oauth_connections (
            user_id, provider, provider_user_id, email, display_name, avatar_url
          )
          values (
            ${user.id}, ${attempt.provider}, ${attempt.provider_user_id},
            ${attempt.provider_email}, ${attempt.provider_display_name}, ${attempt.provider_avatar_url}
          )
          on conflict (user_id, provider) do update
            set provider_user_id = excluded.provider_user_id,
                email = excluded.email,
                display_name = excluded.display_name,
                avatar_url = excluded.avatar_url
        `;
        if (attempt.provider === "discord") {
          const handle = attempt.provider_display_name || attempt.provider_user_id;
          await tx`update users set discord_handle = ${handle} where id = ${user.id}`;
        }
        await tx`update oauth_login_attempts set status = 'consumed' where id = ${attemptId}`;
        return (await issueTokens(tx, user));
      }));
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        return sendError(reply, new ApiError(409, "PROVIDER_ACCOUNT_TAKEN", "PROVIDER_ACCOUNT_TAKEN"));
      }
      return sendError(reply, error);
    }
  });

  // 5. Finish OAuth signup when provider did not return an email
  app.post("/v1/auth/oauth/attempts/:attemptId/account", async (request, reply) => {
    try {
      checkRateLimit(`oauth:signup:${request.ip}`, 15);
      const { attemptId } = request.params as { attemptId?: string };
      if (!attemptId || !UUID_RE.test(attemptId)) {
        throw new ApiError(404, "ATTEMPT_NOT_FOUND", "ATTEMPT_NOT_FOUND");
      }
      const body = (request.body ?? {}) as { secret?: unknown; email?: unknown };
      const secret = typeof body.secret === "string" ? body.secret : "";
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";

      if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
        throw new ApiError(400, "INVALID_EMAIL", "INVALID_EMAIL");
      }
      if (!isAllowedEmailDomain(email)) {
        throw new ApiError(
          400,
          "Apenas e-mails do Gmail, Proton, Hotmail ou Outlook são permitidos.",
          "EMAIL_DOMAIN_NOT_ALLOWED",
        );
      }

      const tokens = await sql.begin(async (tx) => {
        const rows = await tx`select * from oauth_login_attempts where id = ${attemptId} for update`;
        const attempt = rows[0];
        if (
          !attempt ||
          attempt.mode !== "sign_in" ||
          attempt.status !== "ready" ||
          new Date(attempt.expires_at).getTime() < Date.now() ||
          !verifySecret(secret, attempt.secret_hash)
        ) {
          throw new ApiError(404, "ATTEMPT_NOT_FOUND", "ATTEMPT_NOT_FOUND");
        }

        const existing = await tx`select 1 from users where lower(email) = ${email} limit 1`;
        if (existing[0]) {
          await tx`update oauth_login_attempts set requested_email = ${email} where id = ${attemptId}`;
          return null;
        }

        const created = await createOAuthUser(
          tx,
          email,
          attempt.provider as OAuthProvider,
          {
            providerUserId: String(attempt.provider_user_id),
            displayName: attempt.provider_display_name ?? null,
            avatarUrl: attempt.provider_avatar_url ?? null,
            providerEmail: normalizeProviderEmail(attempt.provider_email),
          },
          {
            deviceFingerprint: extractDeviceFingerprint(request.headers),
            ip: request.ip,
          },
        );
        await tx`update oauth_login_attempts set status = 'consumed' where id = ${attemptId}`;
        return (await issueTokens(tx, created));
      });
      if (!tokens) throw new ApiError(409, "EMAIL_ALREADY_USED", "EMAIL_ALREADY_USED");
      return reply.send(tokens);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // 6. List connected OAuth providers for logged-in user
  app.get("/v1/me/connections", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const rows = await sql`
        select provider, email, display_name, avatar_url, created_at
        from user_oauth_connections
        where user_id = ${userId}
      `;
      const [user] = await sql`select has_password from users where id = ${userId}`;
      const byProvider = new Map<string, any>();
      for (const r of rows) byProvider.set(String(r.provider), r);

      const providers: OAuthProvider[] = ["google", "discord"];
      return reply.send({
        items: providers.map((provider) => {
          const r = byProvider.get(provider);
          return {
            provider,
            available: Boolean(getProviderConfig(provider)),
            account: r
              ? {
                  username: String(r.email || r.display_name || provider),
                  displayName: r.display_name ?? null,
                  avatarUrl: r.avatar_url ?? null,
                }
              : null,
            onlySignInMethod: Boolean(r && user?.has_password !== true &&
              rows.filter((connection) => connection.provider === provider || getProviderConfig(connection.provider as OAuthProvider)).length === 1),
          };
        }),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // 7. Connect a new OAuth provider to logged-in account
  app.post("/v1/me/connections/:provider", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`oauth:link:${userId}`, 15);
      const { provider: rawProvider } = request.params as { provider?: string };
      const provider = parseProvider(rawProvider);
      const cfg = getProviderConfig(provider);
      if (!cfg) {
        throw new ApiError(503, "PROVIDER_NOT_CONFIGURED", "PROVIDER_NOT_CONFIGURED");
      }

      void sql`delete from oauth_login_attempts where expires_at < now() - interval '1 hour'`.catch(() => undefined);

      const expiresAt = new Date(Date.now() + ATTEMPT_TTL_MS).toISOString();
      const inserted = await sql`
        insert into oauth_login_attempts (provider, mode, user_id, status, expires_at)
        values (${provider}, 'connect', ${userId}, 'pending', ${expiresAt})
        returning id
      `;
      const attemptId = String(inserted[0].id);
      return reply.send({
        attemptId,
        authorizeUrl: buildAuthorizeUrl(provider, cfg, attemptId),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // 7b. Poll status of a connect attempt for logged-in user
  app.get("/v1/me/connections/attempts/:attemptId", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { attemptId } = request.params as { attemptId?: string };
      if (!attemptId || !UUID_RE.test(attemptId)) {
        throw new ApiError(404, "ATTEMPT_NOT_FOUND", "ATTEMPT_NOT_FOUND");
      }
      const rows = await sql`
        select status, reason, expires_at
        from oauth_login_attempts
        where id = ${attemptId} and user_id = ${userId} and mode = 'connect'
        limit 1
      `;
      const attempt = rows[0];
      if (!attempt) {
        throw new ApiError(404, "ATTEMPT_NOT_FOUND", "ATTEMPT_NOT_FOUND");
      }
      if (attempt.status === "pending" && new Date(attempt.expires_at).getTime() < Date.now()) {
        return reply.send({ status: "failed", reason: "expired" });
      }
      return reply.send({
        status: String(attempt.status),
        reason: attempt.reason ? String(attempt.reason) : null,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // 8. Disconnect an OAuth provider from logged-in account
  app.delete("/v1/me/connections/:provider", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { provider: rawProvider } = request.params as { provider?: string };
      const provider = parseProvider(rawProvider);
      await sql.begin(async (tx) => {
        const [user] = await tx`select has_password from users where id = ${userId} for update`;
        const connections = await tx`select provider from user_oauth_connections where user_id = ${userId}`;
        if (user?.has_password !== true &&
            connections.some((row) => row.provider === provider) &&
            !connections.some((row) => row.provider !== provider && getProviderConfig(row.provider as OAuthProvider))) {
          throw new ApiError(409, "ONLY_SIGN_IN_METHOD", "ONLY_SIGN_IN_METHOD");
        }
        await tx`delete from user_oauth_connections where user_id = ${userId} and provider = ${provider}`;
        if (provider === "discord") {
          await tx`update users set discord_handle = null where id = ${userId}`;
        }
      });
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
