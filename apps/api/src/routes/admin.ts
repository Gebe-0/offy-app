import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "../db.js";
import { ApiError, requireUserId, sendError } from "../http.js";
import { hashSubscriptionKey } from "./billing.js";

function getClientIp(request: FastifyRequest): string {
  const xff = request.headers["x-forwarded-for"];
  const raw = Array.isArray(xff) ? xff[0] : (xff ?? request.ip ?? "");
  return String(raw).split(",")[0].trim().replace(/^::ffff:/, "");
}

function isTailscaleOrLocal(ip: string): boolean {
  if (ip === "127.0.0.1" || ip === "::1" || ip === "localhost") return true;
  // Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
    return true;
  }
  return false;
}

function assertAdminNetwork(request: FastifyRequest): string {
  const ip = getClientIp(request);
  const viaTailscaleHost = request.headers["x-offy-tailscale"] === "1";
  if (!viaTailscaleHost && !isTailscaleOrLocal(ip)) {
    throw new ApiError(404, "NOT_FOUND", "route not found");
  }
  return ip;
}

async function requireAdmin(request: FastifyRequest): Promise<{ userId: string; ip: string }> {
  const ip = assertAdminNetwork(request);
  const userId = requireUserId(request);
  const [user] = await sql`select role from users where id = ${userId} limit 1`;
  if (!user || user.role !== "admin") {
    throw new ApiError(403, "FORBIDDEN", "Acesso restrito ao administrador.");
  }
  return { userId, ip };
}

function generateKeyCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(12);
  let raw = "";
  for (let i = 0; i < 12; i++) {
    raw += alphabet[bytes[i] % alphabet.length];
  }
  return `OFFY-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

async function audit(
  adminUserId: string,
  action: string,
  target: string | null,
  metadata: Record<string, unknown>,
  ip: string,
) {
  await sql`
    insert into admin_audit_logs (admin_user_id, action, target, metadata, ip)
    values (${adminUserId}, ${action}, ${target}, ${sql.json(metadata as any)}, ${ip})
  `.catch(() => undefined);
}

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>OFFY Admin</title>
<style>
  :root{--bg:#09090b;--card:#111114;--border:rgba(255,255,255,.08);--text:#f4f4f5;--muted:#a1a1aa;--accent:#ff4d4f}
  *{box-sizing:border-box} body{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:20px}
  .wrap{max-width:980px;margin:0 auto} h1{margin:0 0 16px;font-size:22px} h2{margin:0 0 12px;font-size:16px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:18px;margin-bottom:16px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:16px}
  .stat{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:14px}
  .stat .v{font-size:24px;font-weight:700;margin-top:4px} .stat .k{font-size:12px;color:var(--muted)}
  input,select,button{font:inherit;border-radius:10px;border:1px solid var(--border);background:#18181b;color:var(--text);padding:10px 12px}
  button{background:var(--accent);border:0;color:#fff;font-weight:600;cursor:pointer} button.sec{background:#27272a}
  .row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
  table{width:100%;border-collapse:collapse;font-size:13px} th,td{text-align:left;padding:8px;border-bottom:1px solid var(--border)}
  .mono{font-family:ui-monospace,monospace} .muted{color:var(--muted);font-size:12px}
  .keys-out{background:#050507;border:1px solid var(--border);border-radius:10px;padding:12px;margin-top:12px;white-space:pre-wrap;font-family:ui-monospace,monospace;font-size:13px}
  .hide{display:none}
</style>
</head>
<body>
<div class="wrap">
  <h1>OFFY • Painel Administrativo</h1>
  <div id="loginBox" class="card">
    <h2>Entrar como Admin</h2>
    <div class="row">
      <input id="email" type="email" placeholder="Email admin" />
      <input id="password" type="password" placeholder="Senha" />
      <button onclick="doLogin()">Entrar</button>
    </div>
    <p id="loginErr" class="muted" style="color:#ff6b6b"></p>
  </div>

  <div id="panel" class="hide">
    <div class="grid" id="stats"></div>

    <div class="card">
      <h2>Gerar Keys</h2>
      <div class="row">
        <select id="planCode">
          <option value="daily">Diária (1 dia)</option>
          <option value="weekly">Semanal (7 dias)</option>
          <option value="monthly" selected>Mensal (30 dias)</option>
          <option value="quarterly">Trimestral (90 dias)</option>
          <option value="yearly">Anual (365 dias)</option>
        </select>
        <input id="qty" type="number" min="1" max="50" value="1" style="width:90px" />
        <input id="note" type="text" placeholder="Nota opcional (ex: Sorteio)" style="flex:1;min-width:180px" />
        <button onclick="genKeys()">Gerar</button>
        <button class="sec" onclick="copyKeys()">Copiar</button>
      </div>
      <div id="keysOut" class="keys-out hide"></div>
    </div>

    <div class="card">
      <h2>Gerenciar Assinatura de Usuário</h2>
      <div class="row">
        <input id="targetUser" type="text" placeholder="Email ou @username" style="flex:1;min-width:200px" />
        <select id="userAction">
          <option value="lifetime">Dar Vitalício</option>
          <option value="add_30">Adicionar +30 dias</option>
          <option value="revoke">Revogar Assinatura</option>
        </select>
        <button onclick="updateUserSub()">Aplicar</button>
      </div>
      <p id="userMsg" class="muted"></p>
    </div>

    <div class="card">
      <h2>Planos & Preços (Checkout Mercado Pago)</h2>
      <table id="plansTable"><thead><tr><th>Plano</th><th>Dias</th><th>Preço (R$)</th><th>No Checkout</th><th></th></tr></thead><tbody></tbody></table>
    </div>

    <div class="card">
      <h2>Últimas Keys Geradas</h2>
      <table id="keysTable"><thead><tr><th>Prefixo</th><th>Plano</th><th>Status</th><th>Nota</th><th>Ação</th></tr></thead><tbody></tbody></table>
    </div>
  </div>
</div>
<script>
let token = sessionStorage.getItem("offy_admin_token") || "";
let lastGenerated = [];

async function apiFetch(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.code || "Erro " + res.status);
  return data;
}

async function doLogin() {
  document.getElementById("loginErr").textContent = "";
  try {
    const res = await apiFetch("/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: document.getElementById("email").value, password: document.getElementById("password").value })
    });
    token = res.accessToken;
    sessionStorage.setItem("offy_admin_token", token);
    await loadAll();
  } catch (e) {
    document.getElementById("loginErr").textContent = e.message;
  }
}

async function loadAll() {
  try {
    const ov = await apiFetch("/v1/admin/overview");
    document.getElementById("loginBox").classList.add("hide");
    document.getElementById("panel").classList.remove("hide");
    document.getElementById("stats").innerHTML = [
      ["Assinaturas Ativas", ov.stats.activeSubscriptions],
      ["Vitalícias", ov.stats.lifetimeUsers],
      ["Expiradas", ov.stats.expiredSubscriptions],
      ["Keys Ativas", ov.stats.activeKeys],
      ["Keys Resgatadas", ov.stats.redeemedKeys],
      ["Receita MP", "R$ " + (ov.stats.revenueCents / 100).toFixed(2)]
    ].map(([k,v]) => '<div class="stat"><div class="k">'+k+'</div><div class="v">'+v+'</div></div>').join("");

    document.querySelector("#plansTable tbody").innerHTML = ov.plans.map(p =>
      '<tr><td>'+p.label+'</td><td>'+p.durationDays+'d</td>' +
      '<td><input id="price_'+p.code+'" type="number" step="0.01" value="'+(p.priceCents/100).toFixed(2)+'" style="width:100px"/></td>' +
      '<td><input id="en_'+p.code+'" type="checkbox" '+(p.checkoutEnabled?'checked':'')+'/></td>' +
      '<td><button class="sec" onclick="savePlan(\\''+p.code+'\\')">Salvar</button></td></tr>'
    ).join("");

    document.querySelector("#keysTable tbody").innerHTML = ov.recentKeys.map(k =>
      '<tr><td class="mono">'+k.codePrefix+'</td><td>'+k.planCode+'</td><td>'+k.status+'</td><td>'+(k.note||'-')+'</td>' +
      '<td>'+(k.status==='active' ? '<button class="sec" onclick="revokeKey(\\''+k.id+'\\')">Revogar</button>' : '-')+'</td></tr>'
    ).join("");
  } catch (e) {
    token = "";
    sessionStorage.removeItem("offy_admin_token");
  }
}

async function genKeys() {
  const res = await apiFetch("/v1/admin/keys", {
    method: "POST",
    body: JSON.stringify({
      planCode: document.getElementById("planCode").value,
      quantity: Number(document.getElementById("qty").value || 1),
      note: document.getElementById("note").value
    })
  });
  lastGenerated = res.keys;
  const out = document.getElementById("keysOut");
  out.textContent = lastGenerated.join("\\n");
  out.classList.remove("hide");
  await loadAll();
}

function copyKeys() {
  if (lastGenerated.length) navigator.clipboard.writeText(lastGenerated.join("\\n"));
}

async function revokeKey(id) {
  await apiFetch("/v1/admin/keys/" + id + "/revoke", { method: "POST" });
  await loadAll();
}

async function savePlan(code) {
  const priceCents = Math.round(Number(document.getElementById("price_" + code).value) * 100);
  const checkoutEnabled = document.getElementById("en_" + code).checked;
  await apiFetch("/v1/admin/plans/" + code, {
    method: "PATCH",
    body: JSON.stringify({ priceCents, checkoutEnabled })
  });
  await loadAll();
}

async function updateUserSub() {
  const target = document.getElementById("targetUser").value.trim();
  const action = document.getElementById("userAction").value;
  const msg = document.getElementById("userMsg");
  try {
    const res = await apiFetch("/v1/admin/users/subscription", {
      method: "POST",
      body: JSON.stringify({ target, action })
    });
    msg.textContent = "Atualizado: " + res.username + " (vitalício=" + res.lifetime + ", expira=" + (res.expiresAt || "n/a") + ")";
    await loadAll();
  } catch (e) {
    msg.textContent = "Erro: " + e.message;
  }
}

if (token) loadAll();
</script>
</body>
</html>`;

export async function registerAdminRoutes(app: FastifyInstance): Promise<void> {
  app.get("/admin", async (request, reply) => {
    try {
      assertAdminNetwork(request);
      reply.type("text/html; charset=utf-8");
      return reply.send(ADMIN_HTML);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/admin/overview", async (request, reply) => {
    try {
      await requireAdmin(request);
      const [[stats], plans, recentKeys] = await Promise.all([
        sql`
          select
            count(*) filter (where subscription_lifetime = true or subscription_expires_at > now())::int as active_subs,
            count(*) filter (where subscription_lifetime = true)::int as lifetime_users,
            count(*) filter (where subscription_lifetime = false and subscription_expires_at is not null and subscription_expires_at <= now())::int as expired_subs,
            (select count(*)::int from subscription_keys where status = 'active') as active_keys,
            (select count(*)::int from subscription_keys where status = 'redeemed') as redeemed_keys,
            coalesce((select sum(amount_cents)::bigint from subscription_payments where status in ('approved','paid','processed')), 0) as revenue_cents
          from users
        `,
        sql`select code, label, duration_days, price_cents, checkout_enabled from subscription_plans order by sort_order asc`,
        sql`select id, code_prefix, plan_code, duration_days, note, status, created_at from subscription_keys order by created_at desc limit 50`,
      ]);

      return reply.send({
        stats: {
          activeSubscriptions: Number(stats?.active_subs ?? 0),
          lifetimeUsers: Number(stats?.lifetime_users ?? 0),
          expiredSubscriptions: Number(stats?.expired_subs ?? 0),
          activeKeys: Number(stats?.active_keys ?? 0),
          redeemedKeys: Number(stats?.redeemed_keys ?? 0),
          revenueCents: Number(stats?.revenue_cents ?? 0),
        },
        plans: plans.map((p: any) => ({
          code: String(p.code),
          label: String(p.label),
          durationDays: Number(p.duration_days),
          priceCents: Number(p.price_cents),
          checkoutEnabled: Boolean(p.checkout_enabled),
        })),
        recentKeys: recentKeys.map((k: any) => ({
          id: String(k.id),
          codePrefix: String(k.code_prefix),
          planCode: String(k.plan_code),
          durationDays: Number(k.duration_days),
          note: k.note ?? null,
          status: String(k.status),
          createdAt: k.created_at,
        })),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/admin/keys", async (request, reply) => {
    try {
      const { userId, ip } = await requireAdmin(request);
      const body = (request.body ?? {}) as { planCode?: unknown; quantity?: unknown; note?: unknown };
      const planCode = typeof body.planCode === "string" ? body.planCode.trim().toLowerCase() : "";
      const quantity = Math.max(1, Math.min(50, Math.floor(Number(body.quantity ?? 1) || 1)));
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 120) || null : null;

      const [plan] = await sql`select code, duration_days from subscription_plans where code = ${planCode} limit 1`;
      if (!plan) throw new ApiError(400, "INVALID_PLAN", "Plano inválido.");

      const keys: string[] = [];
      for (let i = 0; i < quantity; i++) {
        const code = generateKeyCode();
        const codeHash = hashSubscriptionKey(code);
        const codePrefix = code.slice(0, 9);
        await sql`
          insert into subscription_keys (code_hash, code_prefix, plan_code, duration_days, note, created_by)
          values (${codeHash}, ${codePrefix}, ${plan.code}, ${plan.duration_days}, ${note}, ${userId})
        `;
        keys.push(code);
      }

      await audit(userId, "generate_keys", plan.code, { quantity, note }, ip);
      return reply.status(201).send({ keys });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/admin/keys/:id/revoke", async (request, reply) => {
    try {
      const { userId, ip } = await requireAdmin(request);
      const { id } = request.params as { id: string };
      await sql`update subscription_keys set status = 'revoked' where id = ${id} and status = 'active'`;
      await audit(userId, "revoke_key", id, {}, ip);
      return reply.send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch("/v1/admin/plans/:code", async (request, reply) => {
    try {
      const { userId, ip } = await requireAdmin(request);
      const { code } = request.params as { code: string };
      const body = (request.body ?? {}) as { priceCents?: unknown; checkoutEnabled?: unknown };
      const priceCents = Math.max(100, Math.floor(Number(body.priceCents ?? 0)));
      const checkoutEnabled = Boolean(body.checkoutEnabled);
      await sql`
        update subscription_plans
        set price_cents = ${priceCents}, checkout_enabled = ${checkoutEnabled}, updated_at = now()
        where code = ${code}
      `;
      await audit(userId, "update_plan", code, { priceCents, checkoutEnabled }, ip);
      return reply.send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/admin/users/subscription", async (request, reply) => {
    try {
      const { userId, ip } = await requireAdmin(request);
      const body = (request.body ?? {}) as { target?: unknown; action?: unknown };
      const target = typeof body.target === "string" ? body.target.trim().replace(/^@/, "").toLowerCase() : "";
      const action = typeof body.action === "string" ? body.action : "";
      if (!target) throw new ApiError(400, "INVALID_TARGET", "Informe email ou username.");

      const [u] = await sql`
        select id, username from users
        where lower(email) = ${target} or lower(username) = ${target}
        limit 1
      `;
      if (!u) throw new ApiError(404, "USER_NOT_FOUND", "Usuário não encontrado.");

      let updated: any;
      if (action === "lifetime") {
        [updated] = await sql`
          update users set subscription_lifetime = true where id = ${u.id}
          returning username, subscription_lifetime, subscription_expires_at
        `;
      } else if (action === "add_30") {
        [updated] = await sql`
          update users
          set subscription_expires_at = greatest(coalesce(subscription_expires_at, now()), now()) + interval '30 days'
          where id = ${u.id}
          returning username, subscription_lifetime, subscription_expires_at
        `;
      } else if (action === "revoke") {
        [updated] = await sql`
          update users set subscription_lifetime = false, subscription_expires_at = null where id = ${u.id}
          returning username, subscription_lifetime, subscription_expires_at
        `;
      } else {
        throw new ApiError(400, "INVALID_ACTION", "Ação inválida.");
      }

      await audit(userId, `user_sub_${action}`, String(u.id), { target }, ip);
      return reply.send({
        ok: true,
        username: updated.username,
        lifetime: Boolean(updated.subscription_lifetime),
        expiresAt: updated.subscription_expires_at ? new Date(updated.subscription_expires_at).toISOString() : null,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
