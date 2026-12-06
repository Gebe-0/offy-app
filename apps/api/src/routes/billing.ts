import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { sql } from "../db.js";
import { env } from "../env.js";
import { claimTrialIfEligible, extractDeviceFingerprint } from "../trial.js";
import { ApiError, requireUserId, sendError } from "../http.js";
import { checkRateLimit } from "../rateLimit.js";

export function hashSubscriptionKey(rawCode: string): string {
  const normalized = rawCode.trim().toUpperCase().replace(/\s+/g, "");
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

function verifyMercadoPagoSignature(
  xSignature: string | undefined,
  xRequestId: string | undefined,
  dataId: string,
  secret: string,
): boolean {
  if (!secret) return !env.isProduction;
  if (!xSignature) return false;
  let ts = "";
  let v1 = "";
  for (const part of xSignature.split(",")) {
    const [k, v] = part.split("=").map((s) => s.trim());
    if (k === "ts") ts = v ?? "";
    if (k === "v1") v1 = v ?? "";
  }
  if (!ts || !v1) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum)) return false;
  const tsSec = tsNum > 1e12 ? tsNum / 1000 : tsNum;
  if (Math.abs(Date.now() / 1000 - tsSec) > 300) return false;
  const manifest = `id:${dataId.toLowerCase()};request-id:${xRequestId ?? ""};ts:${ts};`;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(manifest)
    .digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(v1.toLowerCase(), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const BILLING_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function creditSubscriptionDays(
  userId: string,
  planCode: string,
  providerPaymentId: string,
  amountCents: number,
  status: string,
  quotedPriceCents?: number | null,
): Promise<boolean> {
  if (!BILLING_UUID_RE.test(userId)) return false;
  return sql.begin(async (tx) => {
    const [plan] = await tx`
      select code, duration_days, price_cents from subscription_plans where code = ${planCode} limit 1
    `;
    if (!plan) return false;
    const expectedPriceCents =
      typeof quotedPriceCents === "number" &&
      Number.isFinite(quotedPriceCents) &&
      quotedPriceCents >= 100
        ? Math.min(quotedPriceCents, Number(plan.price_cents))
        : Number(plan.price_cents);
    if (amountCents < expectedPriceCents) return false;

    const [userExists] = await tx`select id from users where id = ${userId} limit 1`;
    if (!userExists) return false;

    const inserted = await tx`
      insert into subscription_payments (user_id, plan_code, provider, provider_payment_id, amount_cents, status)
      values (${userId}, ${planCode}, 'mercadopago', ${providerPaymentId}, ${amountCents}, ${status})
      on conflict (provider_payment_id) do nothing
      returning id
    `;
    if (inserted.length === 0) return false;

    const days = Number(plan.duration_days);
    await tx`
      update users
      set subscription_expires_at = greatest(coalesce(subscription_expires_at, now()), now()) + make_interval(days => ${days})
      where id = ${userId}
    `;
    return true;
  });
}

export async function registerBillingRoutes(app: FastifyInstance): Promise<void> {
  app.get("/v1/billing/plans", async (_request, reply) => {
    try {
      const rows = await sql`
        select code, label, duration_days, price_cents
        from subscription_plans
        where checkout_enabled = true
        order by sort_order asc
      `;
      return reply.send({
        items: rows.map((r: any) => ({
          code: String(r.code),
          label: String(r.label),
          durationDays: Number(r.duration_days),
          priceCents: Number(r.price_cents),
        })),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/billing/status", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      const [user] = await sql`
        select role, subscription_lifetime, subscription_expires_at
        from users
        where id = ${userId}
        limit 1
      `;
      if (!user) throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
      const lifetime = Boolean(user.subscription_lifetime) || user.role === "admin";
      let expiresAt = user.subscription_expires_at
        ? new Date(user.subscription_expires_at).toISOString()
        : null;
      let trialJustGranted = false;
      if (!lifetime && expiresAt === null) {
        const trial = await claimTrialIfEligible({
          userId,
          deviceFingerprint: extractDeviceFingerprint(request.headers),
          ip: request.ip,
        });
        if (trial.granted && trial.expiresAt) {
          expiresAt = new Date(trial.expiresAt).toISOString();
          trialJustGranted = true;
        }
      }
      const active =
        lifetime ||
        (expiresAt !== null && new Date(expiresAt).getTime() > Date.now());
      return reply.send({
        active,
        lifetime,
        expiresAt,
        role: String(user.role ?? "user"),
        trialJustGranted,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/billing/redeem", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`billing:redeem:${userId}`, 10, 10 * 60_000);
      const body = (request.body ?? {}) as { code?: unknown };
      const rawCode = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
      if (!rawCode || rawCode.length < 8 || rawCode.length > 64) {
        throw new ApiError(400, "Key inválida.", "KEY_INVALID");
      }
      const codeHash = hashSubscriptionKey(rawCode);

      const result = await sql.begin(async (tx) => {
        const [key] = await tx`
          select id, plan_code, duration_days, status
          from subscription_keys
          where code_hash = ${codeHash}
          for update
        `;
        if (!key) {
          throw new ApiError(400, "Key inválida.", "KEY_INVALID");
        }
        if (key.status === "redeemed") {
          throw new ApiError(400, "Esta key já foi usada.", "KEY_ALREADY_USED");
        }
        if (key.status !== "active") {
          throw new ApiError(400, "Esta key foi revogada.", "KEY_REVOKED");
        }
        const [currentUser] = await tx`
          select subscription_lifetime from users where id = ${userId} for update
        `;
        if (!currentUser) {
          throw new ApiError(404, "USER_NOT_FOUND", "USER_NOT_FOUND");
        }
        if (currentUser.subscription_lifetime) {
          throw new ApiError(400, "Sua conta já possui acesso vitalício.", "ALREADY_LIFETIME");
        }
        const days = Number(key.duration_days);
        await tx`
          update subscription_keys
          set status = 'redeemed', redeemed_by = ${userId}, redeemed_at = now()
          where id = ${key.id}
        `;
        const [updated] = await tx`
          update users
          set subscription_expires_at = greatest(coalesce(subscription_expires_at, now()), now()) + make_interval(days => ${days})
          where id = ${userId}
          returning subscription_lifetime, subscription_expires_at
        `;
        return {
          planCode: String(key.plan_code),
          durationDays: days,
          lifetime: Boolean(updated?.subscription_lifetime),
          expiresAt: updated?.subscription_expires_at
            ? new Date(updated.subscription_expires_at).toISOString()
            : null,
        };
      });

      return reply.send({ ok: true, active: true, ...result });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/billing/checkout", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`billing:checkout:${userId}`, 15, 10 * 60_000);
      const mpToken = process.env.MP_ACCESS_TOKEN?.trim();
      if (!mpToken) {
        throw new ApiError(503, "Pagamento indisponível no momento.", "PAYMENT_UNAVAILABLE");
      }

      const body = (request.body ?? {}) as { planCode?: unknown };
      const planCode = typeof body.planCode === "string" ? body.planCode.trim().toLowerCase() : "";
      const [plan] = await sql`
        select code, label, duration_days, price_cents, checkout_enabled
        from subscription_plans
        where code = ${planCode} and checkout_enabled = true
        limit 1
      `;
      if (!plan) {
        throw new ApiError(400, "Plano inválido ou indisponível.", "INVALID_PLAN");
      }

      const [user] = await sql`select email from users where id = ${userId} limit 1`;
      if (!user) {
        throw new ApiError(401, "UNAUTHORIZED", "UNAUTHORIZED");
      }
      const unitPrice = Number(plan.price_cents) / 100;
      const publicBase = (process.env.PUBLIC_API_URL || "https://api.cloudfy.shop").replace(/\/+$/, "");

      const mpRes = await fetch("https://api.mercadopago.com/checkout/preferences", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mpToken}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          items: [
            {
              id: String(plan.code),
              title: `OFFY — ${plan.label}`,
              quantity: 1,
              currency_id: "BRL",
              unit_price: unitPrice,
            },
          ],
          payer: user?.email ? { email: String(user.email) } : undefined,
          statement_descriptor: "OFFY",
          external_reference: `${userId}:${plan.code}:${Number(plan.price_cents)}`,
          notification_url: `${publicBase}/v1/billing/webhook/mercadopago`,
          back_urls: {
            success: `${publicBase}/?payment=success`,
            pending: `${publicBase}/?payment=pending`,
            failure: `${publicBase}/?payment=failure`,
          },
          auto_return: "approved",
        }),
      });

      if (!mpRes.ok) {
        const errText = await mpRes.text().catch(() => "");
        request.log.error({ status: mpRes.status, errText }, "mercadopago preference creation failed");
        throw new ApiError(502, "Falha ao criar checkout no Mercado Pago.", "PAYMENT_GATEWAY_ERROR");
      }

      const pref = (await mpRes.json()) as { id?: string; init_point?: string; sandbox_init_point?: string };
      const checkoutUrl = pref.init_point || pref.sandbox_init_point;
      if (!checkoutUrl) {
        throw new ApiError(502, "URL de checkout não retornada.", "PAYMENT_GATEWAY_ERROR");
      }

      return reply.send({ checkoutUrl, preferenceId: pref.id ?? null });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/billing/pix", async (request, reply) => {
    try {
      const userId = requireUserId(request);
      checkRateLimit(`billing:pix:${userId}`, 15, 10 * 60_000);
      const mpToken = process.env.MP_ACCESS_TOKEN?.trim();
      if (!mpToken) {
        throw new ApiError(503, "Pagamento PIX indisponível no momento.", "PAYMENT_UNAVAILABLE");
      }

      const body = (request.body ?? {}) as { planCode?: unknown };
      const planCode = typeof body.planCode === "string" ? body.planCode.trim().toLowerCase() : "";
      const [plan] = await sql`
        select code, label, duration_days, price_cents, checkout_enabled
        from subscription_plans
        where code = ${planCode} and checkout_enabled = true
        limit 1
      `;
      if (!plan) {
        throw new ApiError(400, "Plano inválido ou indisponível.", "INVALID_PLAN");
      }

      const [user] = await sql`select email from users where id = ${userId} limit 1`;
      if (!user?.email) {
        throw new ApiError(400, "Conta sem e-mail cadastrado.", "USER_EMAIL_REQUIRED");
      }

      const unitPrice = Number(plan.price_cents) / 100;
      const publicBase = (process.env.PUBLIC_API_URL || "https://api.cloudfy.shop").replace(/\/+$/, "");
      const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();

      const mpRes = await fetch("https://api.mercadopago.com/v1/payments", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mpToken}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": crypto.randomUUID(),
        },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          transaction_amount: unitPrice,
          description: `OFFY — ${plan.label}`,
          payment_method_id: "pix",
          external_reference: `${userId}:${plan.code}:${Number(plan.price_cents)}`,
          notification_url: `${publicBase}/v1/billing/webhook/mercadopago`,
          date_of_expiration: expiresAt,
          payer: { email: String(user.email) },
        }),
      });

      if (!mpRes.ok) {
        const errText = await mpRes.text().catch(() => "");
        request.log.error({ status: mpRes.status, errText }, "mercadopago pix creation failed");
        throw new ApiError(502, "Falha ao gerar QR Code PIX no Mercado Pago.", "PAYMENT_GATEWAY_ERROR");
      }

      const mpData = (await mpRes.json()) as {
        id?: number | string;
        date_of_expiration?: string;
        point_of_interaction?: {
          transaction_data?: {
            qr_code?: string;
            qr_code_base64?: string;
          };
        };
      };
      const tx = mpData.point_of_interaction?.transaction_data;
      if (!tx?.qr_code || !tx?.qr_code_base64) {
        throw new ApiError(502, "Mercado Pago não retornou o QR Code PIX.", "PAYMENT_GATEWAY_ERROR");
      }

      return reply.send({
        paymentId: String(mpData.id ?? ""),
        qrCode: tx.qr_code,
        qrCodeBase64: tx.qr_code_base64,
        expiresAt: mpData.date_of_expiration || expiresAt,
        amountCents: Number(plan.price_cents),
        planLabel: String(plan.label),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/billing/webhook/mercadopago", async (request, reply) => {
    try {
      checkRateLimit(`mp:webhook:${request.ip}`, 60, 60_000);
      const mpToken = process.env.MP_ACCESS_TOKEN?.trim();
      const mpSecret = process.env.MP_WEBHOOK_SECRET?.trim() ?? "";
      if (!mpToken) return reply.status(200).send({ ok: true });

      const query = (request.query ?? {}) as Record<string, unknown>;
      const body = (request.body ?? {}) as Record<string, any>;
      const dataId = String(query["data.id"] ?? body?.data?.id ?? body?.id ?? "").trim();
      const eventType = String(body?.type ?? query?.type ?? query?.topic ?? "").toLowerCase();

      if (!dataId) return reply.status(200).send({ ok: true });

      const xSignature = request.headers["x-signature"] as string | undefined;
      const xRequestId = request.headers["x-request-id"] as string | undefined;
      if (!verifyMercadoPagoSignature(xSignature, xRequestId, dataId, mpSecret)) {
        request.log.warn({ dataId }, "invalid mercadopago webhook signature");
        return reply.status(401).send({ code: "INVALID_SIGNATURE" });
      }

      // Only process payment notifications (avoid order: vs pay: double-credit)
      if (eventType.includes("order")) {
        return reply.status(200).send({ ok: true });
      }

      const payRes = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(dataId)}`, {
        headers: { Authorization: `Bearer ${mpToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!payRes.ok) {
        if (payRes.status === 404) {
          return reply.status(200).send({ ok: true });
        }
        request.log.error({ status: payRes.status, dataId }, "mercadopago payment fetch transient failure");
        return reply.status(502).send({ code: "UPSTREAM_ERROR" });
      }
      const payment = (await payRes.json()) as any;
      const canonicalPaymentId = String(payment?.id ?? dataId).trim();
      const status = String(payment?.status ?? "").toLowerCase();
      const currency = String(payment?.currency_id ?? "").toUpperCase();
      const extRef = String(payment?.external_reference ?? "");
      const [userId, planCode, quotedRaw] = extRef.split(":");
      const quotedPriceCents = quotedRaw ? Number.parseInt(quotedRaw, 10) : null;
      const amountCents = Math.round(Number(payment?.transaction_amount ?? 0) * 100);

      if (status === "approved" && currency === "BRL" && userId && planCode) {
        const credited = await creditSubscriptionDays(
          userId,
          planCode,
          `pay:${canonicalPaymentId}`,
          amountCents,
          status,
          quotedPriceCents,
        );
        if (!credited) {
          request.log.warn(
            { canonicalPaymentId, userId, planCode, amountCents },
            "approved mercadopago payment was not credited (already processed or amount/plan mismatch)",
          );
        }
      }

      return reply.status(200).send({ ok: true });
    } catch (error) {
      request.log.error(error, "mercadopago webhook error");
      return reply.status(500).send({ code: "WEBHOOK_PROCESSING_ERROR" });
    }
  });
}
