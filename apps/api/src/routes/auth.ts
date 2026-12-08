import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AuthTokens } from "@offy/contracts";
import { sql, type Sql } from "../db.js";
import { sendPasswordResetEmail } from "../email.js";
import { claimTrialIfEligible, extractDeviceFingerprint } from "../trial.js";
import {
  accessTokenExpiry,
  extractSessionIdFromAuthHeader,
  getDummyPasswordHash,
  hashPassword,
  hashRefreshToken,
  hashResetCode,
  newRefreshToken,
  refreshExpiry,
  signAccessToken,
  verifyPassword,
  verifyAccessToken,
} from "../auth.js";
import { ApiError, requireUserId, sendError } from "../http.js";
import { isAllowedEmailDomain } from "../users.js";
import { checkRateLimit } from "../rateLimit.js";
import { EMAIL_PATTERN, USERNAME_PATTERN, accountUser } from "../users.js";

interface AuthBody {
  email?: unknown;
  password?: unknown;
  username?: unknown;
  displayName?: unknown;
}

function requireEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw new ApiError(400, "INVALID_EMAIL", "INVALID_EMAIL");
  }
  return email;
}

function requireAllowedEmail(value: unknown): string {
  const email = requireEmail(value);
  if (!isAllowedEmailDomain(email)) {
    throw new ApiError(
      400,
      "Apenas e-mails do Gmail, Proton, Hotmail ou Outlook são permitidos.",
      "EMAIL_DOMAIN_NOT_ALLOWED",
    );
  }
  return email;
}

function requirePassword(value: unknown): string {
  const password = typeof value === "string" ? value : "";
  if (password.length < 8 || password.length > 200) {
    throw new ApiError(400, "PASSWORD_TOO_SHORT", "PASSWORD_TOO_SHORT");
  }
  return password;
}

async function issueTokens(row: any, db: any = sql): Promise<AuthTokens> {
  const refresh = newRefreshToken();
  const [createdSession] = await db`
    insert into refresh_tokens (user_id, token_hash, expires_at)
    values (${row.id}, ${hashRefreshToken(refresh)}, ${refreshExpiry()})
    returning id
  `;
  const sessionId = createdSession ? String(createdSession.id) : undefined;
  // Limite de no máximo 2 dispositivos/sessões ativas por conta
  await db`
    update refresh_tokens
    set revoked_at = now()
    where id in (
      select id from refresh_tokens
      where user_id = ${row.id} and revoked_at is null and expires_at > now()
      order by created_at desc
      offset 2
    )
  `;
  return {
    accessToken: signAccessToken(String(row.id), sessionId),
    refreshToken: refresh,
    accessTokenExpiresAt: accessTokenExpiry(),
    user: accountUser(row),
  };
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post("/v1/auth/register", async (request, reply) => {
    try {
      checkRateLimit(`reg:${request.ip}`, 10);
      const body = (request.body ?? {}) as AuthBody;
      const email = requireAllowedEmail(body.email);
      const password = requirePassword(body.password);
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      const displayName =
        typeof body.displayName === "string" && body.displayName.trim().length > 0
          ? body.displayName.trim().slice(0, 64)
          : username;

      if (!USERNAME_PATTERN.test(username)) {
        throw new ApiError(400, "INVALID_USERNAME", "INVALID_USERNAME");
      }

      const existing = await sql`
        select 1 from users where lower(email) = ${email} or lower(username) = ${username} limit 1
      `;
      if (existing[0]) throw new ApiError(409, "ACCOUNT_EXISTS", "ACCOUNT_EXISTS");

      const passwordHash = await hashPassword(password);
      const deviceFingerprint = extractDeviceFingerprint(request.headers);
      const created = await sql.begin(async (tx) => {
        const inserted = await tx`
          insert into users (email, password_hash, username, display_name)
          values (${email}, ${passwordHash}, ${username}, ${displayName})
          returning *
        `;
        const user = inserted[0];
        const trial = await claimTrialIfEligible(
          { userId: user.id, deviceFingerprint, ip: request.ip },
          tx as unknown as Sql,
        );
        if (trial.granted) {
          user.subscription_expires_at = trial.expiresAt;
        }
        return user;
      });
      return reply.send(await issueTokens(created));
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "23505") {
        return sendError(reply, new ApiError(409, "ACCOUNT_EXISTS", "ACCOUNT_EXISTS"));
      }
      return sendError(reply, error);
    }
  });

  app.post("/v1/auth/login", async (request, reply) => {
    try {
      checkRateLimit(`login:ip:${request.ip}`, 15);
      const body = (request.body ?? {}) as AuthBody;
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !password) throw new ApiError(400, "INVALID_CREDENTIALS", "INVALID_CREDENTIALS");

      checkRateLimit(`login:email:${email}`, 10);

      const rows = await sql`select * from users where lower(email) = ${email} limit 1`;
      const row = rows[0];
      const targetHash = (row?.has_password === false ? null : row?.password_hash) ?? (await getDummyPasswordHash());
      const passwordOk = await verifyPassword(password, targetHash);
      if (!row || row.has_password === false || !passwordOk) {
        throw new ApiError(401, "INVALID_CREDENTIALS", "INVALID_CREDENTIALS");
      }
      if (row.is_disabled) {
        throw new ApiError(403, "Esta conta foi desativada.", "ACCOUNT_DISABLED");
      }
      if (row.has_password == null) {
        // A successful password login establishes the credential for legacy accounts.
        await sql`update users set has_password = true
          where id = ${row.id} and has_password is null and password_hash = ${row.password_hash}`;
        row.has_password = true;
      }
      if (!row.subscription_lifetime && row.role !== "admin" && !row.subscription_expires_at) {
        const trial = await claimTrialIfEligible({
          userId: row.id,
          deviceFingerprint: extractDeviceFingerprint(request.headers),
          ip: request.ip,
        });
        if (trial.granted) {
          row.subscription_expires_at = trial.expiresAt;
        }
      }
      return reply.send(await issueTokens(row));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/auth/username-available", async (request, reply) => {
    try {
      checkRateLimit(`username-check:${request.ip}`, 30, 60_000);
      const q = request.query as Record<string, unknown>;
      const username = typeof q.username === "string" ? q.username.trim().toLowerCase() : "";
      if (!USERNAME_PATTERN.test(username)) {
        return reply.send({ username, valid: false, available: false });
      }
      const rows = await sql`select 1 from users where lower(username) = ${username} limit 1`;
      return reply.send({ username, valid: true, available: !rows[0] });
    } catch (error) { return sendError(reply, error); }
  });

  app.post("/v1/auth/recovery-link", async (request, reply) => {
    try {
      checkRateLimit(`recovery:ip:${request.ip}`, 5);
      const email = requireEmail((request.body as { email?: unknown } | null)?.email);
      checkRateLimit(`recovery:email:${email}`, 3, 5 * 60_000);
      const [user] = await sql`select id from users where lower(email) = ${email} limit 1`;
      if (user) {
        const code = String(crypto.randomInt(100000, 1000000));
        await sql`update password_reset_codes set used_at = now()
          where user_id = ${user.id} and used_at is null`;
        await sql`insert into password_reset_codes (user_id, code_hash, expires_at)
          values (${user.id}, ${hashResetCode(String(user.id), code)}, now() + interval '30 minutes')`;
        void sendPasswordResetEmail(email, code, 30).catch((error) => request.log.error(error, "password recovery email failed"));
      }
      return reply.status(202).send({ expiresInMinutes: 30 });
    } catch (error) { return sendError(reply, error); }
  });

  app.post("/v1/auth/forgot-password", async (request, reply) => {
    try {
      checkRateLimit(`forgot:ip:${request.ip}`, 5);
      const body = (request.body ?? {}) as { email?: unknown };
      const email = requireEmail(body.email);
      checkRateLimit(`forgot:email:${email}`, 3, 5 * 60_000);

      const rows = await sql`select id from users where lower(email) = ${email} limit 1`;
      const user = rows[0];
      if (user) {
        const code = String(crypto.randomInt(100000, 1000000));
        const codeHash = hashResetCode(String(user.id), code);
        const expiresAt = new Date(Date.now() + 15 * 60_000);

        await sql`
          update password_reset_codes
          set used_at = now()
          where user_id = ${user.id} and used_at is null
        `;
        await sql`
          insert into password_reset_codes (user_id, code_hash, expires_at)
          values (${user.id}, ${codeHash}, ${expiresAt})
        `;

        // Dispara o envio de forma assíncrona para evitar timing oracle de enumeração de contas
        void sendPasswordResetEmail(email, code).catch((mailErr) => {
          request.log.error(mailErr, "failed to send password reset email");
        });
      }

      return reply.send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/auth/reset-password", async (request, reply) => {
    try {
      checkRateLimit(`reset:ip:${request.ip}`, 10);
      const body = (request.body ?? {}) as {
        email?: unknown;
        code?: unknown;
        newPassword?: unknown;
      };
      const email = requireEmail(body.email);
      checkRateLimit(`reset:email:${email}`, 8, 5 * 60_000);

      const code = typeof body.code === "string" ? body.code.trim() : "";
      const newPassword = requirePassword(body.newPassword);

      if (!/^\d{6}$/.test(code)) {
        throw new ApiError(400, "Código inválido ou expirado.", "INVALID_OR_EXPIRED_CODE");
      }

      const users = await sql`select id from users where lower(email) = ${email} limit 1`;
      const user = users[0];
      if (!user) {
        throw new ApiError(400, "Código inválido ou expirado.", "INVALID_OR_EXPIRED_CODE");
      }

      // Incrementa attempts atomicamente antes da verificação para evitar TOCTOU paralelo
      const claimed = await sql`
        with latest as (
          select id
          from password_reset_codes
          where user_id = ${user.id}
            and used_at is null
            and expires_at > now()
          order by created_at desc
          limit 1
        )
        update password_reset_codes prc
        set attempts = prc.attempts + 1
        from latest
        where prc.id = latest.id
          and prc.attempts < 5
          and prc.used_at is null
        returning prc.id, prc.code_hash
      `;

      const record = claimed[0];
      if (!record) {
        throw new ApiError(400, "Código inválido ou expirado.", "INVALID_OR_EXPIRED_CODE");
      }

      const incomingHash = hashResetCode(String(user.id), code);
      const expectedBuf = Buffer.from(String(record.code_hash), "hex");
      const incomingBuf = Buffer.from(incomingHash, "hex");
      const valid =
        expectedBuf.length === incomingBuf.length &&
        crypto.timingSafeEqual(expectedBuf, incomingBuf);

      if (!valid) {
        throw new ApiError(400, "Código inválido ou expirado.", "INVALID_OR_EXPIRED_CODE");
      }

      const nextPasswordHash = await hashPassword(newPassword);

      await sql.begin(async (tx: any) => {
        await tx`select id from users where id = ${user.id} for update`;
        const consumed = await tx`
          update password_reset_codes
          set used_at = now()
          where id = ${record.id} and used_at is null
          returning id
        `;
        if (!consumed[0]) {
          throw new ApiError(400, "Código inválido ou expirado.", "INVALID_OR_EXPIRED_CODE");
        }
        await tx`
          update users
          set password_hash = ${nextPasswordHash}, has_password = true, password_changed_at = now()
          where id = ${user.id}
        `;
        await tx`
          update refresh_tokens
          set revoked_at = now()
          where user_id = ${user.id} and revoked_at is null
        `;
      });

      return reply.send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/auth/refresh", async (request, reply) => {
    try {
      checkRateLimit(`refresh:ip:${request.ip}`, 30);
      const body = (request.body ?? {}) as { refreshToken?: unknown };
      const token = typeof body.refreshToken === "string" ? body.refreshToken : "";
      if (!token) throw new ApiError(401, "INVALID_REFRESH_TOKEN", "INVALID_REFRESH_TOKEN");

      const tokenHash = hashRefreshToken(token);

      // Rotação atômica serializada por usuário contra reset de senha concorrente
      const tokens = await sql.begin(async (tx: any) => {
        const found = await tx`
          select id, user_id, expires_at from refresh_tokens
          where token_hash = ${tokenHash} and revoked_at is null
          limit 1
        `;
        if (!found[0]) throw new ApiError(401, "INVALID_REFRESH_TOKEN", "INVALID_REFRESH_TOKEN");

        const users = await tx`select u.*, exists(select 1 from user_oauth_connections c where c.user_id = u.id) as has_oauth_connection from users u where u.id = ${found[0].user_id} for update`;
        if (!users[0]) throw new ApiError(401, "INVALID_REFRESH_TOKEN", "INVALID_REFRESH_TOKEN");
        if (users[0].is_disabled) {
          throw new ApiError(403, "Esta conta foi desativada.", "ACCOUNT_DISABLED");
        }

        const revoked = await tx`
          update refresh_tokens
          set revoked_at = now()
          where id = ${found[0].id} and revoked_at is null
          returning id, expires_at
        `;
        if (!revoked[0]) throw new ApiError(401, "INVALID_REFRESH_TOKEN", "INVALID_REFRESH_TOKEN");
        if (new Date(revoked[0].expires_at).getTime() < Date.now()) {
          throw new ApiError(401, "REFRESH_SESSION_EXPIRED", "REFRESH_SESSION_EXPIRED");
        }

        return issueTokens(users[0], tx);
      });

      return reply.send(tokens);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/auth/logout", async (request, reply) => {
    try {
      checkRateLimit(`logout:ip:${request.ip}`, 30);
      const body = (request.body ?? {}) as { refreshToken?: unknown };
      const token = typeof body.refreshToken === "string" ? body.refreshToken : "";
      if (token) {
        await sql`
          update refresh_tokens set revoked_at = now()
          where token_hash = ${hashRefreshToken(token)} and revoked_at is null
        `;
      }
      return reply.status(204).send();
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/me/sessions", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const currentSid = extractSessionIdFromAuthHeader(request.headers.authorization);
      const rows = await sql`select id, created_at, expires_at, revoked_at from refresh_tokens
        where user_id = ${userId} and revoked_at is null and expires_at > now()
        order by created_at desc`;
      return reply.send({ items: rows.map((row, index) => ({
        id: String(row.id),
        device: { os: null, client: "desktop", appVersion: null, browser: null },
        signedInAt: row.created_at.toISOString(),
        lastActiveAt: row.created_at.toISOString(),
        current: currentSid ? String(row.id) === currentSid : index === 0,
      })) });
    } catch (error) { return sendError(reply, error); }
  });

  app.delete("/v1/me/sessions/:sessionId", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const { sessionId } = request.params as { sessionId: string };
      const result = await sql`update refresh_tokens set revoked_at = now()
        where id::text = ${sessionId} and user_id = ${userId} and revoked_at is null`;
      if (!result.count) throw new ApiError(404, "SESSION_NOT_FOUND", "SESSION_NOT_FOUND");
      return reply.status(204).send();
    } catch (error) { return sendError(reply, error); }
  });

  app.delete("/v1/me/sessions", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const currentSid = extractSessionIdFromAuthHeader(request.headers.authorization);
      if (currentSid) {
        await sql`update refresh_tokens set revoked_at = now()
          where user_id = ${userId} and revoked_at is null and id::text <> ${currentSid}`;
      } else {
        await sql`update refresh_tokens set revoked_at = now()
          where user_id = ${userId} and revoked_at is null
            and id <> (select id from refresh_tokens where user_id = ${userId} and revoked_at is null and expires_at > now() order by created_at desc limit 1)`;
      }
      return reply.status(204).send();
    } catch (error) { return sendError(reply, error); }
  });

  app.put("/v1/me/password", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const currentSid = extractSessionIdFromAuthHeader(request.headers.authorization);
      checkRateLimit(`password-change:${userId}`, 5, 60 * 60_000);
      const body = (request.body ?? {}) as { currentPassword?: unknown; newPassword?: unknown; signOutOtherSessions?: unknown };
      const password = requirePassword(body.newPassword);
      const [user] = await sql`select * from users where id = ${userId}`;
      if (!user) throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
      if (user.has_password !== false) {
        if (typeof body.currentPassword !== "string" || !await verifyPassword(body.currentPassword, user.password_hash)) {
          throw new ApiError(401, "INVALID_CREDENTIALS", "INVALID_CREDENTIALS");
        }
      }
      const passwordHash = await hashPassword(password);
      await sql.begin(async (tx: any) => {
        await tx`update users set password_hash = ${passwordHash}, has_password = true, password_changed_at = now() where id = ${userId}`;
        if (body.signOutOtherSessions !== false) {
          if (currentSid) {
            await tx`update refresh_tokens set revoked_at = now()
              where user_id = ${userId} and revoked_at is null and id::text <> ${currentSid}`;
          } else {
            await tx`update refresh_tokens set revoked_at = now()
              where user_id = ${userId} and revoked_at is null
                and id <> (select id from refresh_tokens where user_id = ${userId} and revoked_at is null and expires_at > now() order by created_at desc limit 1)`;
          }
        }
      });
      return reply.status(204).send();
    } catch (error) { return sendError(reply, error); }
  });

  app.put("/v1/me/email", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`email-change:${userId}`, 5, 60 * 60_000);
      const body = (request.body ?? {}) as { email?: unknown; password?: unknown };
      const email = requireAllowedEmail(body.email);
      const [user] = await sql`select * from users where id = ${userId}`;
      if (!user) throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
      if (user.has_password !== false && (typeof body.password !== "string" || !await verifyPassword(body.password, user.password_hash))) {
        throw new ApiError(401, "INVALID_CREDENTIALS", "INVALID_CREDENTIALS");
      }
      const [updated] = await sql`update users set email = ${email} where id = ${userId} returning *`;
      if (!updated) throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
      return reply.send(accountUser(updated));
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "23505") {
        return sendError(reply, new ApiError(409, "EMAIL_ALREADY_USED", "EMAIL_ALREADY_USED"));
      }
      return sendError(reply, error);
    }
  });

  app.put("/v1/me/username", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const username = String((request.body as { username?: unknown } | null)?.username ?? "").trim().toLowerCase();
      if (!USERNAME_PATTERN.test(username)) throw new ApiError(400, "INVALID_USERNAME", "INVALID_USERNAME");
      const [updated] = await sql`update users set username = ${username}
        where id = ${userId} and not exists(select 1 from users where lower(username) = ${username} and id <> ${userId})
        returning *`;
      if (!updated) {
        const [exists] = await sql`select 1 from users where lower(username) = ${username} and id <> ${userId}`;
        if (exists) throw new ApiError(409, "USERNAME_TAKEN", "USERNAME_TAKEN");
        throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
      }
      return reply.send(accountUser(updated));
    } catch (error) { return sendError(reply, error); }
  });

  app.delete("/v1/me", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`account-delete:${userId}`, 5, 60 * 60_000);
      const body = (request.body ?? {}) as { password?: unknown; confirmation?: unknown };
      const [user] = await sql`select * from users where id = ${userId}`;
      if (!user) throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
      if (user.has_password === false) {
        if (body.confirmation !== user.username) throw new ApiError(400, "CONFIRMATION_REQUIRED", "CONFIRMATION_REQUIRED");
      } else if (typeof body.password !== "string" || !await verifyPassword(body.password, user.password_hash)) {
        throw new ApiError(401, "INVALID_CREDENTIALS", "INVALID_CREDENTIALS");
      }
      await sql`delete from users where id = ${userId}`;
      return reply.status(204).send();
    } catch (error) { return sendError(reply, error); }
  });

  app.get("/v1/me", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const rows = await sql`select u.*, exists(select 1 from user_oauth_connections c where c.user_id = u.id) as has_oauth_connection from users u where u.id = ${userId} limit 1`;
      if (!rows[0]) throw new ApiError(401, "UNAUTHORIZED", "UNAUTHORIZED");
      return reply.send(accountUser(rows[0]));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // o cliente pode mandar um token vazio depois de limpar a sessão
  app.get("/v1/auth/session", async (request, reply) => {
    try {
      const header = request.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
      const payload = token ? verifyAccessToken(token) : null;
      return reply.send({ authenticated: Boolean(payload) });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
