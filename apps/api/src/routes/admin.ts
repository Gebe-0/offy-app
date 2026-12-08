import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "../db.js";
import { ApiError, requireUserId, sendError } from "../http.js";
import { checkRateLimit } from "../rateLimit.js";
import { markUserDisabled } from "../users.js";
import { hashSubscriptionKey } from "./billing.js";

const ADMIN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getClientIp(request: FastifyRequest): string {
  return String(request.ip ?? "").trim().replace(/^::ffff:/, "");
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
    throw new ApiError(404, "route not found", "NOT_FOUND");
  }
  return ip;
}

async function requireAdmin(request: FastifyRequest): Promise<{ userId: string; ip: string }> {
  const ip = assertAdminNetwork(request);
  const userId = requireUserId(request);
  const [user] = await sql`select role from users where id = ${userId} limit 1`;
  if (!user || user.role !== "admin") {
    throw new ApiError(403, "Acesso restrito ao administrador.", "FORBIDDEN");
  }
  checkRateLimit(`admin:${userId}`, 120, 60_000);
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
<title>OFFY Console</title>
<style>
  :root {
    --bg: #08080a;
    --sidebar: #0c0c0f;
    --surface: #111115;
    --surface-2: #17171d;
    --surface-hover: #1c1c23;
    --border: rgba(255, 255, 255, 0.07);
    --border-strong: rgba(255, 255, 255, 0.14);
    --text: #f4f4f6;
    --text-2: #a1a1aa;
    --text-3: #71717a;
    --accent: #ff3b4e;
    --accent-hover: #ff5263;
    --accent-soft: rgba(255, 59, 78, 0.12);
    --ok: #22c55e;
    --ok-soft: rgba(34, 197, 94, 0.12);
    --gold: #f59e0b;
    --gold-soft: rgba(245, 158, 11, 0.12);
    --info: #60a5fa;
    --info-soft: rgba(96, 165, 250, 0.12);
    --danger: #ef4444;
    --danger-soft: rgba(239, 68, 68, 0.12);
  }

  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
    font-size: 13px;
  }

  .hide { display: none !important; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .num { font-variant-numeric: tabular-nums; }

  /* Login screen */
  .login-shell {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
  }
  .login-card {
    width: 100%;
    max-width: 380px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 28px;
  }
  .login-brand {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 20px;
  }
  .brand-mark {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: var(--accent);
    display: grid;
    place-items: center;
    font-weight: 800;
    font-size: 13px;
    color: #fff;
    letter-spacing: -0.04em;
    flex-shrink: 0;
  }
  .login-card h1 {
    margin: 0 0 6px;
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.02em;
  }
  .login-card p {
    margin: 0 0 20px;
    color: var(--text-2);
    line-height: 1.5;
  }
  .field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
  .field label { font-size: 12px; color: var(--text-2); font-weight: 500; }

  /* App Shell */
  .shell {
    display: flex;
    min-height: 100vh;
  }
  .sidebar {
    width: 228px;
    flex-shrink: 0;
    background: var(--sidebar);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    padding: 18px 12px;
    position: sticky;
    top: 0;
    height: 100vh;
  }
  .sidebar-head {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 8px 18px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 14px;
  }
  .sidebar-title {
    font-weight: 700;
    font-size: 14px;
    letter-spacing: -0.02em;
    line-height: 1.1;
  }
  .sidebar-sub {
    font-size: 11px;
    color: var(--text-3);
    margin-top: 2px;
  }
  .nav {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1;
  }
  .nav-btn {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 10px;
    border-radius: 10px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
    transition: background 0.12s, color 0.12s;
  }
  .nav-btn:hover { background: var(--surface-2); color: var(--text); }
  .nav-btn.active {
    background: var(--surface-2);
    border-color: var(--border);
    color: var(--text);
  }
  .nav-left { display: flex; align-items: center; gap: 9px; }
  .nav-count {
    font-size: 11px;
    color: var(--text-3);
    background: rgba(255,255,255,0.04);
    padding: 2px 7px;
    border-radius: 999px;
    font-variant-numeric: tabular-nums;
  }
  .sidebar-foot {
    padding-top: 12px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .net-tag {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 11px;
    color: var(--text-3);
    padding: 4px 8px;
  }
  .net-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--ok);
  }

  /* Main content */
  .main {
    flex: 1;
    min-width: 0;
    padding: 24px 28px 48px;
    max-width: 1280px;
  }
  .page-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 20px;
  }
  .page-head h2 {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
    letter-spacing: -0.025em;
  }
  .page-head p {
    margin: 3px 0 0;
    color: var(--text-2);
    font-size: 12.5px;
  }

  /* KPI Strip */
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: 20px;
  }
  .kpi {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
  }
  .kpi-label { font-size: 11.5px; color: var(--text-2); font-weight: 500; }
  .kpi-val {
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.03em;
    margin-top: 6px;
    font-variant-numeric: tabular-nums;
  }
  .kpi-sub { font-size: 11px; color: var(--text-3); margin-top: 3px; font-variant-numeric: tabular-nums; }

  /* Cards & Controls */
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    overflow: hidden;
    margin-bottom: 16px;
  }
  .panel-head {
    padding: 14px 16px;
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .panel-title { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; margin: 0; }
  .panel-body { padding: 16px; }

  input, select {
    font: inherit;
    font-size: 13px;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 8px 11px;
    outline: none;
    transition: border-color 0.12s;
  }
  input:focus, select:focus { border-color: var(--border-strong); }
  input::placeholder { color: var(--text-3); }
  input[type="number"]::-webkit-inner-spin-button,
  input[type="number"]::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
  input[type="number"] { -moz-appearance: textfield; appearance: textfield; }

  .stepper {
    display: inline-flex;
    align-items: center;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 9px;
    overflow: hidden;
    height: 35px;
  }
  .stepper:focus-within { border-color: var(--border-strong); }
  .stepper input {
    border: 0;
    background: transparent;
    border-radius: 0;
    padding: 0 6px;
    text-align: center;
    height: 100%;
  }
  .stepper-btn {
    width: 28px;
    height: 100%;
    border: 0;
    background: transparent;
    color: var(--text-2);
    display: grid;
    place-items: center;
    cursor: pointer;
    padding: 0;
    transition: background 0.12s, color 0.12s;
  }
  .stepper-btn:hover { background: rgba(255,255,255,0.06); color: var(--text); }
  .stepper-btn svg { width: 12px; height: 12px; stroke: currentColor; stroke-width: 2.2; fill: none; }

  .btn {
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    border-radius: 9px;
    padding: 8px 13px;
    border: 1px solid transparent;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: background 0.12s, border-color 0.12s, opacity 0.12s;
    white-space: nowrap;
  }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary { background: var(--accent); color: #fff; }
  .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
  .btn-ghost {
    background: var(--surface-2);
    border-color: var(--border);
    color: var(--text);
  }
  .btn-ghost:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--border-strong); }

  /* Compact Row Action Buttons */
  .act-group { display: inline-flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 4px; }
  .act {
    font: inherit;
    font-size: 11px;
    font-weight: 600;
    padding: 4px 7px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text-2);
    cursor: pointer;
    transition: all 0.12s;
    white-space: nowrap;
  }
  .act:disabled { opacity: 0.4; cursor: not-allowed; }
  .act.add:hover:not(:disabled) { background: var(--ok-soft); border-color: rgba(34,197,94,0.3); color: var(--ok); }
  .act.sub:hover:not(:disabled) { background: var(--info-soft); border-color: rgba(96,165,250,0.3); color: var(--info); }
  .act.life:hover:not(:disabled) { background: var(--gold-soft); border-color: rgba(245,158,11,0.3); color: var(--gold); }
  .act.rev:hover:not(:disabled) { background: var(--danger-soft); border-color: rgba(239,68,68,0.3); color: #f87171; }
  .act.del:hover:not(:disabled) { background: var(--danger); border-color: var(--danger); color: #fff; }
  .act.disable:hover:not(:disabled) { background: rgba(245,158,11,0.16); border-color: rgba(245,158,11,0.38); color: #fbbf24; }
  .act.enable { background: rgba(34,197,94,0.12); border-color: rgba(34,197,94,0.32); color: #4ade80; }
  .act.enable:hover:not(:disabled) { background: rgba(34,197,94,0.22); border-color: rgba(34,197,94,0.5); color: #86efac; }
  .disabled-tag {
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--danger-soft);
    color: #f87171;
    border: 1px solid rgba(239,68,68,0.28);
    margin-left: 6px;
  }
  tr.row-disabled td:not(:last-child) { opacity: 0.58; }

  /* Filters */
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1; justify-content: flex-end; }
  .search-input { width: 240px; max-width: 100%; }
  .seg {
    display: inline-flex;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 2px;
    gap: 2px;
  }
  .seg button {
    font: inherit;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-2);
    background: transparent;
    border: 0;
    border-radius: 7px;
    padding: 5px 10px;
    cursor: pointer;
    transition: background 0.12s, color 0.12s;
  }
  .seg button.active { background: var(--surface-2); color: var(--text); }

  /* Tables */
  .table-wrap { overflow-x: hidden; }
  table { width: 100%; border-collapse: collapse; }
  th {
    text-align: left;
    padding: 10px 10px;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-3);
    background: rgba(255, 255, 255, 0.015);
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  td {
    padding: 10px 10px;
    border-bottom: 1px solid var(--border);
    vertical-align: middle;
  }
  tbody tr:hover { background: rgba(255, 255, 255, 0.018); }
  tbody tr:last-child td { border-bottom: 0; }

  .user-cell { display: flex; align-items: center; gap: 9px; min-width: 130px; }
  .avatar {
    width: 30px;
    height: 30px;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    display: grid;
    place-items: center;
    font-size: 11px;
    font-weight: 700;
    color: var(--text-2);
    flex-shrink: 0;
    text-transform: uppercase;
  }
  .user-name { font-weight: 600; color: var(--text); display: flex; align-items: center; gap: 6px; }
  .user-handle { font-size: 11.5px; color: var(--text-3); margin-top: 1px; }
  .role-tag {
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--accent-soft);
    color: #ff7885;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
  }
  .badge::before { content: ""; width: 5px; height: 5px; border-radius: 999px; background: currentColor; }
  .badge.active { background: var(--ok-soft); color: var(--ok); }
  .badge.trial { background: var(--info-soft); color: var(--info); }
  .badge.lifetime { background: var(--gold-soft); color: var(--gold); }
  .badge.expired { background: var(--danger-soft); color: #f87171; }
  .badge.none { background: rgba(255,255,255,0.05); color: var(--text-3); }
  .badge.redeemed { background: var(--info-soft); color: var(--info); }
  .badge.revoked { background: var(--danger-soft); color: #f87171; }

  .sub-meta { font-size: 11.5px; color: var(--text-3); margin-top: 3px; font-variant-numeric: tabular-nums; }
  .empty { padding: 36px 16px; text-align: center; color: var(--text-3); }

  .keys-out {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
    margin-top: 12px;
    white-space: pre-wrap;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12.5px;
    line-height: 1.65;
    color: var(--ok);
  }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

  /* Toast */
  .toast {
    position: fixed;
    right: 20px;
    bottom: 20px;
    background: #18181f;
    border: 1px solid var(--border-strong);
    color: var(--text);
    padding: 10px 14px;
    border-radius: 10px;
    font-size: 12.5px;
    font-weight: 500;
    box-shadow: 0 12px 32px rgba(0,0,0,0.55);
    opacity: 0;
    transform: translateY(8px);
    transition: opacity 0.18s, transform 0.18s;
    pointer-events: none;
    z-index: 50;
  }
  .toast.show { opacity: 1; transform: translateY(0); }

  @media (max-width: 960px) {
    .shell { flex-direction: column; }
    .sidebar { width: 100%; height: auto; position: static; flex-direction: row; align-items: center; padding: 12px 16px; gap: 12px; }
    .sidebar-head { border-bottom: 0; padding: 0; margin: 0; }
    .nav { flex-direction: row; overflow-x: auto; }
    .nav-btn { width: auto; }
    .sidebar-foot { flex-direction: row; border-top: 0; padding-top: 0; align-items: center; }
    .net-tag { display: none; }
    .main { padding: 18px 16px 40px; }
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
</head>
<body>

<!-- Login -->
<div id="loginBox" class="login-shell">
  <div class="login-card">
    <div class="login-brand">
      <div class="brand-mark">OF</div>
      <div>
        <div class="sidebar-title">OFFY Console</div>
        <div class="sidebar-sub">Acesso restrito via Tailscale</div>
      </div>
    </div>
    <h1>Entrar como administrador</h1>
    <p>Autentique com o e-mail e senha da sua conta OFFY.</p>
    <div class="field">
      <label for="email">E-mail</label>
      <input id="email" type="email" placeholder="admin@exemplo.com" autocomplete="username" />
    </div>
    <div class="field">
      <label for="password">Senha</label>
      <input id="password" type="password" placeholder="••••••••" autocomplete="current-password" onkeydown="if(event.key==='Enter')doLogin()" />
    </div>
    <button class="btn btn-primary" style="width:100%;height:38px;margin-top:6px" onclick="doLogin()">Entrar</button>
    <div id="loginErr" style="color:#f87171;font-size:12px;margin-top:10px;min-height:16px"></div>
  </div>
</div>

<!-- App Shell -->
<div id="appShell" class="shell hide">
  <aside class="sidebar">
    <div class="sidebar-head">
      <div class="brand-mark">OF</div>
      <div>
        <div class="sidebar-title">OFFY Console</div>
        <div class="sidebar-sub">Administração</div>
      </div>
    </div>

    <nav class="nav">
      <button class="nav-btn active" data-tab="users" onclick="switchTab('users')">
        <span class="nav-left">Usuários</span>
        <span id="navUsersCount" class="nav-count">0</span>
      </button>
      <button class="nav-btn" data-tab="keys" onclick="switchTab('keys')">
        <span class="nav-left">Keys</span>
        <span id="navKeysCount" class="nav-count">0</span>
      </button>
      <button class="nav-btn" data-tab="plans" onclick="switchTab('plans')">
        <span class="nav-left">Planos &amp; Preços</span>
        <span id="navPlansCount" class="nav-count">0</span>
      </button>
      <button class="nav-btn" data-tab="payments" onclick="switchTab('payments')">
        <span class="nav-left">Pagamentos</span>
        <span id="navPaymentsCount" class="nav-count">0</span>
      </button>
      <button class="nav-btn" data-tab="audit" onclick="switchTab('audit')">
        <span class="nav-left">Auditoria</span>
        <span id="navAuditCount" class="nav-count">0</span>
      </button>
    </nav>

    <div class="sidebar-foot">
      <div class="net-tag"><span class="net-dot"></span>Tailscale Private</div>
      <button class="btn btn-ghost" style="width:100%" onclick="doLogout()">Sair</button>
    </div>
  </aside>

  <main class="main">
    <div class="page-head">
      <div>
        <h2 id="pageTitle">Usuários</h2>
        <p id="pageSub">Gerencie contas, tempo de assinatura e acessos em tempo real.</p>
      </div>
      <button class="btn btn-ghost" onclick="loadAll(true)">Atualizar</button>
    </div>

    <div class="kpi-grid" id="stats"></div>

    <!-- TAB: USERS -->
    <section id="tab-users">
      <div class="panel">
        <div class="panel-head">
          <h3 class="panel-title">Todos os usuários</h3>
          <div class="toolbar">
            <div class="seg" id="userFilters">
              <button class="active" data-f="all" onclick="setUserFilter('all')">Todos</button>
              <button data-f="active" onclick="setUserFilter('active')">Ativos</button>
              <button data-f="trial" onclick="setUserFilter('trial')">Em trial</button>
              <button data-f="lifetime" onclick="setUserFilter('lifetime')">Vitalício</button>
              <button data-f="inactive" onclick="setUserFilter('inactive')">Sem plano</button>
            </div>
            <input id="userSearch" class="search-input" type="search" placeholder="Buscar nome, @user ou email..." oninput="renderUsers()" />
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Usuário</th>
                <th>E-mail</th>
                <th>Versão</th>
                <th>Assinatura</th>
                <th>Cadastro</th>
                <th style="text-align:right">Ações</th>
              </tr>
            </thead>
            <tbody id="usersTbody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB: KEYS -->
    <section id="tab-keys" class="hide">
      <div class="panel">
        <div class="panel-head">
          <h3 class="panel-title">Gerar novas keys</h3>
        </div>
        <div class="panel-body">
          <div class="row">
            <select id="planCode">
              <option value="daily">Diária (1 dia)</option>
              <option value="weekly">Semanal (7 dias)</option>
              <option value="monthly" selected>Mensal (30 dias)</option>
              <option value="quarterly">Trimestral (90 dias)</option>
              <option value="yearly">Anual (365 dias)</option>
            </select>
            <div class="stepper" title="Quantidade">
              <button type="button" class="stepper-btn" onclick="stepInput('qty', -1, 1, 50, 0)" aria-label="Diminuir"><svg viewBox="0 0 16 16"><path d="M3 8h10"/></svg></button>
              <input id="qty" type="number" min="1" max="50" value="1" style="width:44px" class="num" />
              <button type="button" class="stepper-btn" onclick="stepInput('qty', 1, 1, 50, 0)" aria-label="Aumentar"><svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10"/></svg></button>
            </div>
            <input id="note" type="text" placeholder="Nota opcional (ex: Sorteio, VIP)" style="flex:1;min-width:200px" />
            <button class="btn btn-primary" onclick="genKeys()">Gerar keys</button>
            <button class="btn btn-ghost" onclick="copyKeys()">Copiar</button>
          </div>
          <div id="keysOut" class="keys-out hide"></div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h3 class="panel-title">Últimas keys geradas</h3>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Prefixo</th>
                <th>Plano</th>
                <th>Status</th>
                <th>Nota</th>
                <th>Criada em</th>
                <th style="text-align:right">Ação</th>
              </tr>
            </thead>
            <tbody id="keysTbody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB: PLANS -->
    <section id="tab-plans" class="hide">
      <div class="panel">
        <div class="panel-head">
          <h3 class="panel-title">Planos &amp; Preços (Checkout Mercado Pago)</h3>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Plano</th>
                <th>Duração</th>
                <th>Preço (R$)</th>
                <th>Checkout ativo</th>
                <th style="text-align:right">Ação</th>
              </tr>
            </thead>
            <tbody id="plansTbody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB: PAYMENTS -->
    <section id="tab-payments" class="hide">
      <div class="panel">
        <div class="panel-head">
          <h3 class="panel-title">Histórico de Pagamentos (Mercado Pago)</h3>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Usuário</th>
                <th>Plano</th>
                <th>Valor</th>
                <th>Status</th>
                <th>ID MP</th>
                <th>Data</th>
              </tr>
            </thead>
            <tbody id="paymentsTbody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB: AUDIT -->
    <section id="tab-audit" class="hide">
      <div class="panel">
        <div class="panel-head">
          <h3 class="panel-title">Logs de Auditoria</h3>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Admin</th>
                <th>Ação</th>
                <th>Alvo</th>
                <th>IP</th>
                <th>Data</th>
              </tr>
            </thead>
            <tbody id="auditTbody"></tbody>
          </table>
        </div>
      </div>
    </section>
  </main>
</div>

<div id="toast" class="toast"></div>

<script>
let token = sessionStorage.getItem("offy_admin_token") || "";
let state = { stats: null, users: [], plans: [], recentKeys: [] };
let activeTab = "users";
let userFilter = "all";
let lastGenerated = [];
let toastTimer;

function esc(str) {
  return String(str ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
}

function notify(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

async function apiFetch(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(opts.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.code || "Erro " + res.status);
  return data;
}

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  ["users", "keys", "plans", "payments", "audit"].forEach(t => {
    document.getElementById("tab-" + t).classList.toggle("hide", t !== tab);
  });
  const meta = {
    users: ["Usuários", "Gerencie contas, tempo de assinatura e acessos em tempo real."],
    keys: ["Keys de assinatura", "Gere chaves em lote, acompanhe resgates e revogue acessos."],
    plans: ["Planos & Preços", "Configure os valores e disponibilidade do checkout Mercado Pago."],
    payments: ["Pagamentos", "Extrato real de PIX e cartão processados pelo Mercado Pago."],
    audit: ["Auditoria", "Histórico completo de ações administrativas realizadas no console."]
  }[tab];
  document.getElementById("pageTitle").textContent = meta[0];
  document.getElementById("pageSub").textContent = meta[1];
}

function setUserFilter(f) {
  userFilter = f;
  document.querySelectorAll("#userFilters button").forEach(b => b.classList.toggle("active", b.dataset.f === f));
  renderUsers();
}

function formatDate(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit" });
}

function getUserSubInfo(u) {
  if (u.lifetime) {
    return { status: "lifetime", label: "Vitalício", detail: "Acesso permanente" };
  }
  if (!u.expiresAt) {
    return { status: "none", label: "Sem plano", detail: "Nunca assinou" };
  }
  const ms = new Date(u.expiresAt).getTime() - Date.now();
  if (ms > 0) {
    const totalHours = Math.floor(ms / 3600000);
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    const rem = days > 0 ? days + "d " + hours + "h restantes" : Math.max(1, hours) + "h restantes";
    if (u.trial && u.trial.active) {
      return {
        status: "trial",
        label: "Trial · " + rem,
        detail: "HWID " + u.trial.hwidPrefix,
      };
    }
    return { status: "active", label: rem, detail: "Até " + formatDate(u.expiresAt) };
  }
  const agoDays = Math.max(1, Math.floor(Math.abs(ms) / 86400000));
  return { status: "expired", label: "Expirada", detail: "Há " + agoDays + "d (" + formatDate(u.expiresAt) + ")" };
}

function initials(name) {
  const parts = String(name || "?").trim().split(/\\s+/);
  return ((parts[0]?.[0] || "") + (parts[1]?.[0] || parts[0]?.[1] || "")).toUpperCase() || "?";
}

function renderUsers() {
  const q = (document.getElementById("userSearch").value || "").trim().toLowerCase();
  const list = state.users.filter(u => {
    const info = getUserSubInfo(u);
    if (userFilter === "active" && info.status !== "active" && info.status !== "lifetime" && info.status !== "trial") return false;
    if (userFilter === "trial" && info.status !== "trial") return false;
    if (userFilter === "lifetime" && info.status !== "lifetime") return false;
    if (userFilter === "inactive" && (info.status === "active" || info.status === "lifetime" || info.status === "trial")) return false;
    if (!q) return true;
    return (
      (u.displayName || "").toLowerCase().includes(q) ||
      (u.username || "").toLowerCase().includes(q) ||
      (u.email || "").toLowerCase().includes(q)
    );
  });

  const tbody = document.getElementById("usersTbody");
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty">Nenhum usuário encontrado.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map(u => {
    const sub = getUserSubInfo(u);
    const uid = esc(u.id);
    const hasSub = sub.status === "active" || sub.status === "lifetime" || sub.status === "trial";
    return (
      '<tr class="' + (u.disabled ? 'row-disabled' : '') + '">' +
        '<td>' +
          '<div class="user-cell">' +
            '<div class="avatar">' + esc(initials(u.displayName || u.username)) + '</div>' +
            '<div>' +
              '<div class="user-name">' + esc(u.displayName || u.username) + (u.role === "admin" ? ' <span class="role-tag">Admin</span>' : '') + (u.disabled ? ' <span class="disabled-tag">Desativada</span>' : '') + '</div>' +
              '<div class="user-handle">@' + esc(u.username) + '</div>' +
            '</div>' +
          '</div>' +
        '</td>' +
        '<td style="color:var(--text-2)">' + esc(u.email) + '</td>' +
        '<td class="mono" style="color:var(--text-2)">' + (u.clientVersion ? 'v' + esc(u.clientVersion) : '<span style="color:var(--text-3)">-</span>') + '</td>' +
        '<td>' +
          '<span class="badge ' + sub.status + '">' + esc(sub.label) + '</span>' +
          '<div class="sub-meta">' + esc(sub.detail) + '</div>' +
        '</td>' +
        '<td class="num" style="color:var(--text-3)">' + formatDate(u.createdAt) + '</td>' +
        '<td style="text-align:right">' +
          '<div class="act-group">' +
            '<button class="act add" onclick="userAction(this,\\'' + uid + '\\',\\'add_30\\')">+30d</button>' +
            '<button class="act sub" ' + (!u.expiresAt ? 'disabled' : '') + ' onclick="userAction(this,\\'' + uid + '\\',\\'sub_30\\')">-30d</button>' +
            '<button class="act life" ' + (u.lifetime ? 'disabled' : '') + ' onclick="userAction(this,\\'' + uid + '\\',\\'lifetime\\')">Vitalício</button>' +
            '<button class="act rev" ' + (!hasSub ? 'disabled' : '') + ' onclick="userAction(this,\\'' + uid + '\\',\\'revoke\\')">Revogar</button>' +
            (u.trial ? '<button class="act" onclick="userAction(this,\\'' + uid + '\\',\\'reset_trial\\')">Reset trial</button>' : '') +
            '<button class="act" onclick="disconnectUser(this,\\'' + uid + '\\',\\'' + esc(u.username) + '\\')">Desconectar</button>' +
            '<button class="act ' + (u.disabled ? 'enable' : 'disable') + '" ' + (u.role === "admin" ? 'disabled' : '') + ' onclick="toggleDisableUser(this,\\'' + uid + '\\',\\'' + esc(u.username) + '\\',' + (!u.disabled) + ')">' + (u.disabled ? 'Ativar' : 'Desativar') + '</button>' +
            '<button class="act del" ' + (u.role === "admin" ? 'disabled' : '') + ' onclick="deleteUser(this,\\'' + uid + '\\',\\'' + esc(u.username) + '\\')">Excluir</button>' +
          '</div>' +
        '</td>' +
      '</tr>'
    );
  }).join("");
}

function renderAll() {
  const s = state.stats;
  document.getElementById("navUsersCount").textContent = s.totalUsers;
  document.getElementById("navKeysCount").textContent = s.activeKeys;
  document.getElementById("navPlansCount").textContent = state.plans.length;
  document.getElementById("navPaymentsCount").textContent = (state.payments || []).length;
  document.getElementById("navAuditCount").textContent = (state.auditLogs || []).length;

  document.getElementById("stats").innerHTML = [
    ["Usuários", s.totalUsers, s.expiredSubscriptions + " expirados"],
    ["Assinaturas ativas", s.activeSubscriptions, "Inclui vitalícios · " + (s.activeTrials || 0) + " em trial"],
    ["Vitalícios", s.lifetimeUsers, "Sem vencimento"],
    ["Keys disponíveis", s.activeKeys, s.redeemedKeys + " resgatadas"],
    ["Receita MP", "R$ " + (s.revenueCents / 100).toFixed(2).replace(".", ","), "Pagamentos aprovados"]
  ].map(([k, v, sub]) =>
    '<div class="kpi"><div class="kpi-label">' + k + '</div><div class="kpi-val">' + v + '</div><div class="kpi-sub">' + sub + '</div></div>'
  ).join("");

  renderUsers();

  document.getElementById("plansTbody").innerHTML = state.plans.map(p =>
    '<tr>' +
      '<td style="font-weight:600">' + esc(p.label) + '</td>' +
      '<td class="num" style="color:var(--text-2)">' + p.durationDays + ' dias</td>' +
      '<td>' +
        '<div class="stepper">' +
          '<button type="button" class="stepper-btn" onclick="stepInput(\\'price_' + esc(p.code) + '\\', -1, 1, 9999, 2)" aria-label="Diminuir"><svg viewBox="0 0 16 16"><path d="M3 8h10"/></svg></button>' +
          '<input id="price_' + esc(p.code) + '" type="number" step="0.10" value="' + (p.priceCents / 100).toFixed(2) + '" style="width:74px" class="num" />' +
          '<button type="button" class="stepper-btn" onclick="stepInput(\\'price_' + esc(p.code) + '\\', 1, 1, 9999, 2)" aria-label="Aumentar"><svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10"/></svg></button>' +
        '</div>' +
      '</td>' +
      '<td><input id="en_' + esc(p.code) + '" type="checkbox" ' + (p.checkoutEnabled ? 'checked' : '') + ' /></td>' +
      '<td style="text-align:right"><button class="btn btn-ghost" onclick="savePlan(\\'' + esc(p.code) + '\\')">Salvar</button></td>' +
    '</tr>'
  ).join("");

  const keysTbody = document.getElementById("keysTbody");
  if (!state.recentKeys.length) {
    keysTbody.innerHTML = '<tr><td colspan="6" class="empty">Nenhuma key gerada ainda.</td></tr>';
  } else {
    keysTbody.innerHTML = state.recentKeys.map(k =>
      '<tr>' +
        '<td class="mono">' + esc(k.codePrefix) + '</td>' +
        '<td>' + esc(k.planCode) + ' <span style="color:var(--text-3)">(' + k.durationDays + 'd)</span></td>' +
        '<td><span class="badge ' + esc(k.status) + '">' + esc(k.status) + '</span></td>' +
        '<td style="color:var(--text-2)">' + esc(k.note || '-') + '</td>' +
        '<td class="num" style="color:var(--text-3)">' + formatDate(k.createdAt) + '</td>' +
        '<td style="text-align:right">' + (k.status === "active" ? '<button class="act rev" onclick="revokeKey(\\'' + esc(k.id) + '\\')">Revogar</button>' : '<span style="color:var(--text-3)">-</span>') + '</td>' +
      '</tr>'
    ).join("");
  }

  const paymentsTbody = document.getElementById("paymentsTbody");
  const payments = state.payments || [];
  if (!payments.length) {
    paymentsTbody.innerHTML = '<tr><td colspan="6" class="empty">Nenhum pagamento registrado ainda.</td></tr>';
  } else {
    paymentsTbody.innerHTML = payments.map(p => {
      const ok = p.status === "approved" || p.status === "paid" || p.status === "processed";
      const cls = ok ? "active" : (p.status === "pending" ? "lifetime" : "revoked");
      return (
        '<tr>' +
          '<td><div style="font-weight:600">@' + esc(p.username || "desconhecido") + '</div><div class="user-handle">' + esc(p.email || "") + '</div></td>' +
          '<td>' + esc(p.planCode) + '</td>' +
          '<td class="num" style="font-weight:600">R$ ' + (p.amountCents / 100).toFixed(2).replace(".", ",") + '</td>' +
          '<td><span class="badge ' + cls + '">' + esc(p.status) + '</span></td>' +
          '<td class="mono" style="color:var(--text-3)">' + esc(p.providerPaymentId || "-") + '</td>' +
          '<td class="num" style="color:var(--text-3)">' + formatDate(p.createdAt) + '</td>' +
        '</tr>'
      );
    }).join("");
  }

  const auditTbody = document.getElementById("auditTbody");
  const logs = state.auditLogs || [];
  if (!logs.length) {
    auditTbody.innerHTML = '<tr><td colspan="5" class="empty">Nenhuma ação registrada ainda.</td></tr>';
  } else {
    auditTbody.innerHTML = logs.map(l =>
      '<tr>' +
        '<td style="font-weight:600">@' + esc(l.adminUsername || "admin") + '</td>' +
        '<td class="mono">' + esc(l.action) + '</td>' +
        '<td style="color:var(--text-2)">' + esc(l.target || "-") + '</td>' +
        '<td class="mono" style="color:var(--text-3)">' + esc(l.ip || "-") + '</td>' +
        '<td class="num" style="color:var(--text-3)">' + formatDate(l.createdAt) + '</td>' +
      '</tr>'
    ).join("");
  }
}

function doLogout() {
  token = "";
  sessionStorage.removeItem("offy_admin_token");
  document.getElementById("appShell").classList.add("hide");
  document.getElementById("loginBox").classList.remove("hide");
}

async function doLogin() {
  document.getElementById("loginErr").textContent = "";
  try {
    const res = await apiFetch("/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({
        email: document.getElementById("email").value,
        password: document.getElementById("password").value
      })
    });
    token = res.accessToken;
    sessionStorage.setItem("offy_admin_token", token);
    await loadAll();
  } catch (e) {
    document.getElementById("loginErr").textContent = e.message;
  }
}

async function loadAll(showToast = false) {
  try {
    state = await apiFetch("/v1/admin/overview");
    document.getElementById("loginBox").classList.add("hide");
    document.getElementById("appShell").classList.remove("hide");
    renderAll();
    if (showToast) notify("Dados atualizados");
  } catch (e) {
    doLogout();
  }
}

function stepInput(id, delta, min, max, decimals) {
  const el = document.getElementById(id);
  if (!el) return;
  const cur = Number(el.value || 0);
  const next = Math.min(max, Math.max(min, cur + delta));
  el.value = decimals > 0 ? next.toFixed(decimals) : String(Math.round(next));
}

async function userAction(btn, userId, action) {
  if (action === "revoke" && !confirm("Revogar a assinatura deste usuário?")) return;
  if (action === "reset_trial" && !confirm("Resetar o registro de trial deste usuário e liberar o HWID?")) return;
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "...";
  try {
    const res = await apiFetch("/v1/admin/users/subscription", {
      method: "POST",
      body: JSON.stringify({ userId, action })
    });
    const labels = {
      add_30: "+30 dias adicionados",
      sub_30: "30 dias removidos",
      lifetime: "Vitalício concedido",
      revoke: "Assinatura revogada"
    };
    notify((labels[action] || "Atualizado") + " para @" + res.username);
    await loadAll();
  } catch (e) {
    notify("Erro: " + e.message);
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function disconnectUser(btn, userId, username) {
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "...";
  try {
    await apiFetch("/v1/admin/users/" + encodeURIComponent(userId) + "/disconnect", { method: "POST" });
    notify("Sessões de @" + username + " derrubadas");
    btn.disabled = false;
    btn.textContent = prev;
  } catch (e) {
    notify("Erro: " + e.message);
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function toggleDisableUser(btn, userId, username, shouldDisable) {
  const msg = shouldDisable
    ? "Desativar a conta @" + username + "? Ninguém poderá logar nem usar esta conta até você reativar."
    : "Reativar a conta @" + username + "? O usuário poderá voltar a logar normalmente.";
  if (!confirm(msg)) return;
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "...";
  try {
    await apiFetch("/v1/admin/users/" + encodeURIComponent(userId) + "/toggle-disabled", {
      method: "POST",
      body: JSON.stringify({ disabled: shouldDisable }),
    });
    notify(shouldDisable ? "Conta @" + username + " desativada" : "Conta @" + username + " reativada");
    await loadAll();
  } catch (err) {
    notify(err.message || "Falha ao atualizar status da conta", true);
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function deleteUser(btn, userId, username) {
  if (!confirm("Excluir permanentemente a conta @" + username + "? Essa ação não pode ser desfeita.")) return;
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "...";
  try {
    await apiFetch("/v1/admin/users/" + encodeURIComponent(userId), { method: "DELETE" });
    notify("Conta @" + username + " excluída");
    await loadAll();
  } catch (e) {
    notify("Erro: " + e.message);
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function genKeys() {
  try {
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
    notify(lastGenerated.length + " key(s) gerada(s)");
    await loadAll();
  } catch (e) {
    notify("Erro: " + e.message);
  }
}

function copyKeys() {
  if (!lastGenerated.length) return;
  navigator.clipboard.writeText(lastGenerated.join("\\n"));
  notify("Keys copiadas para a área de transferência");
}

async function revokeKey(id) {
  try {
    await apiFetch("/v1/admin/keys/" + id + "/revoke", { method: "POST" });
    notify("Key revogada");
    await loadAll();
  } catch (e) {
    notify("Erro: " + e.message);
  }
}

async function savePlan(code) {
  try {
    const priceCents = Math.round(Number(document.getElementById("price_" + code).value) * 100);
    const checkoutEnabled = document.getElementById("en_" + code).checked;
    await apiFetch("/v1/admin/plans/" + code, {
      method: "PATCH",
      body: JSON.stringify({ priceCents, checkoutEnabled })
    });
    notify("Plano atualizado");
    await loadAll();
  } catch (e) {
    notify("Erro: " + e.message);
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
      const [[stats], plans, recentKeys, users, payments, auditLogs] = await Promise.all([
        sql`
          select
            count(*)::int as total_users,
            count(*) filter (where subscription_lifetime = true or subscription_expires_at > now())::int as active_subs,
            count(*) filter (where subscription_lifetime = true)::int as lifetime_users,
            count(*) filter (where subscription_lifetime = false and subscription_expires_at is not null and subscription_expires_at <= now())::int as expired_subs,
            (select count(*)::int from subscription_keys where status = 'active') as active_keys,
            (select count(*)::int from subscription_keys where status = 'redeemed') as redeemed_keys,
            (select count(*)::int from trial_claims tc join users tu on tu.id = tc.user_id where tc.revoked_at is null and tu.subscription_lifetime = false and tu.role <> 'admin' and tu.subscription_expires_at > now() and tu.subscription_expires_at <= tc.expires_at + interval '1 second') as active_trials,
            coalesce((select sum(amount_cents)::bigint from subscription_payments where status in ('approved','paid','processed')), 0) as revenue_cents
          from users
        `,
        sql`select code, label, duration_days, price_cents, checkout_enabled from subscription_plans order by sort_order asc`,
        sql`select id, code_prefix, plan_code, duration_days, note, status, created_at from subscription_keys order by created_at desc limit 50`,
        sql`
          select
            u.id, u.display_name, u.username, u.email, u.role,
            u.is_disabled, u.disabled_at,
            u.subscription_lifetime, u.subscription_expires_at, u.last_client_version, u.created_at,
            tc.id as trial_id, tc.hwid_hash as trial_hwid_hash,
            tc.granted_at as trial_granted_at, tc.expires_at as trial_expires_at, tc.revoked_at as trial_revoked_at
          from users u
          left join trial_claims tc on tc.user_id = u.id
          order by u.created_at desc
          limit 500
        `,
        sql`
          select p.id, p.provider_payment_id, p.plan_code, p.amount_cents, p.status, p.created_at, u.username, u.email
          from subscription_payments p
          left join users u on u.id = p.user_id
          order by p.created_at desc
          limit 100
        `,
        sql`
          select l.id, l.action, l.target, l.ip, l.created_at, u.username as admin_username
          from admin_audit_logs l
          left join users u on u.id = l.admin_user_id
          order by l.created_at desc
          limit 100
        `,
      ]);

      return reply.send({
        stats: {
          totalUsers: Number(stats?.total_users ?? 0),
          activeSubscriptions: Number(stats?.active_subs ?? 0),
          lifetimeUsers: Number(stats?.lifetime_users ?? 0),
          expiredSubscriptions: Number(stats?.expired_subs ?? 0),
          activeKeys: Number(stats?.active_keys ?? 0),
          redeemedKeys: Number(stats?.redeemed_keys ?? 0),
          activeTrials: Number(stats?.active_trials ?? 0),
          revenueCents: Number(stats?.revenue_cents ?? 0),
        },
        users: users.map((u: any) => {
          const expiresAtIso = u.subscription_expires_at ? new Date(u.subscription_expires_at).toISOString() : null;
          const trialExpiresIso = u.trial_expires_at ? new Date(u.trial_expires_at).toISOString() : null;
          const trialActive =
            Boolean(u.trial_id) &&
            !u.trial_revoked_at &&
            !u.subscription_lifetime &&
            u.role !== "admin" &&
            expiresAtIso !== null &&
            trialExpiresIso !== null &&
            new Date(expiresAtIso).getTime() > Date.now() &&
            new Date(expiresAtIso).getTime() <= new Date(trialExpiresIso).getTime() + 1000;
          return {
            id: String(u.id),
            displayName: u.display_name ? String(u.display_name) : String(u.username),
            username: String(u.username),
            email: String(u.email),
            role: String(u.role ?? "user"),
            disabled: Boolean(u.is_disabled),
            disabledAt: u.disabled_at ? new Date(u.disabled_at).toISOString() : null,
            lifetime: Boolean(u.subscription_lifetime),
            expiresAt: expiresAtIso,
            clientVersion: u.last_client_version ? String(u.last_client_version) : null,
            createdAt: u.created_at,
            trial: u.trial_id
              ? {
                  grantedAt: u.trial_granted_at,
                  expiresAt: trialExpiresIso,
                  revokedAt: u.trial_revoked_at ?? null,
                  hwidPrefix: String(u.trial_hwid_hash ?? "").slice(0, 12),
                  active: trialActive,
                }
              : null,
          };
        }),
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
        payments: payments.map((p: any) => ({
          id: String(p.id),
          providerPaymentId: p.provider_payment_id ? String(p.provider_payment_id) : null,
          planCode: String(p.plan_code),
          amountCents: Number(p.amount_cents),
          status: String(p.status),
          username: p.username ? String(p.username) : null,
          email: p.email ? String(p.email) : null,
          createdAt: p.created_at,
        })),
        auditLogs: auditLogs.map((l: any) => ({
          id: String(l.id),
          action: String(l.action),
          target: l.target ? String(l.target) : null,
          ip: l.ip ? String(l.ip) : null,
          adminUsername: l.admin_username ? String(l.admin_username) : null,
          createdAt: l.created_at,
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
      if (!plan) throw new ApiError(400, "Plano inválido.", "INVALID_PLAN");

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
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        throw new ApiError(400, "ID de chave inválido.", "INVALID_KEY_ID");
      }
      const updated = await sql`update subscription_keys set status = 'revoked' where id = ${id} and status = 'active' returning id`;
      if (!updated[0]) throw new ApiError(404, "Key ativa não encontrada.", "KEY_NOT_FOUND");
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
      const rawPrice = Number(body.priceCents);
      if (!Number.isFinite(rawPrice) || rawPrice < 100) {
        throw new ApiError(400, "Preço inválido (mínimo R$ 1,00).", "INVALID_PRICE");
      }
      const priceCents = Math.floor(rawPrice);
      const checkoutEnabled = Boolean(body.checkoutEnabled);
      const updated = await sql`
        update subscription_plans
        set price_cents = ${priceCents}, checkout_enabled = ${checkoutEnabled}, updated_at = now()
        where code = ${code}
        returning code
      `;
      if (!updated[0]) throw new ApiError(404, "Plano não encontrado.", "PLAN_NOT_FOUND");
      await audit(userId, "update_plan", code, { priceCents, checkoutEnabled }, ip);
      return reply.send({ ok: true });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/admin/users/subscription", async (request, reply) => {
    try {
      const { userId, ip } = await requireAdmin(request);
      const body = (request.body ?? {}) as { userId?: unknown; target?: unknown; action?: unknown };
      const targetUserId = typeof body.userId === "string" ? body.userId.trim() : "";
      const target = typeof body.target === "string" ? body.target.trim().replace(/^@/, "").toLowerCase() : "";
      const action = typeof body.action === "string" ? body.action : "";
      if (!targetUserId && !target) throw new ApiError(400, "Informe usuário, email ou username.", "INVALID_TARGET");
      if (targetUserId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetUserId)) {
        throw new ApiError(400, "ID de usuário inválido.", "INVALID_USER_ID");
      }

      const [u] = targetUserId
        ? await sql`select id, username from users where id = ${targetUserId} limit 1`
        : await sql`
            select id, username from users
            where lower(email) = ${target} or lower(username) = ${target}
            limit 1
          `;
      if (!u) throw new ApiError(404, "Usuário não encontrado.", "USER_NOT_FOUND");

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
      } else if (action === "sub_30") {
        [updated] = await sql`
          update users
          set subscription_expires_at = case
            when subscription_expires_at is null then null
            else subscription_expires_at - interval '30 days'
          end
          where id = ${u.id}
          returning username, subscription_lifetime, subscription_expires_at
        `;
      } else if (action === "revoke") {
        [updated] = await sql.begin(async (tx) => {
          await tx`update trial_claims set revoked_at = now() where user_id = ${u.id} and revoked_at is null`;
          return tx`
            update users set subscription_lifetime = false, subscription_expires_at = null where id = ${u.id}
            returning username, subscription_lifetime, subscription_expires_at
          `;
        });
      } else if (action === "reset_trial") {
        [updated] = await sql.begin(async (tx) => {
          const [tc] = await tx`select expires_at from trial_claims where user_id = ${u.id} limit 1`;
          await tx`delete from trial_claims where user_id = ${u.id}`;
          if (tc?.expires_at) {
            return tx`
              update users
              set subscription_expires_at = case
                when subscription_expires_at is not null and subscription_expires_at <= ${tc.expires_at}::timestamptz + interval '1 second'
                then null
                else subscription_expires_at
              end
              where id = ${u.id}
              returning username, subscription_lifetime, subscription_expires_at
            `;
          }
          return tx`
            select username, subscription_lifetime, subscription_expires_at
            from users where id = ${u.id}
          `;
        });
      } else {
        throw new ApiError(400, "Ação inválida.", "INVALID_ACTION");
      }

      await audit(userId, `user_sub_${action}`, String(u.id), { target: target || targetUserId }, ip);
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

  app.post("/v1/admin/users/:id/disconnect", async (request, reply) => {
    try {
      const { userId, ip } = await requireAdmin(request);
      const { id } = request.params as { id: string };
      if (!id || !ADMIN_UUID_RE.test(id)) throw new ApiError(400, "ID inválido.", "INVALID_USER");
      const [u] = await sql`select id, username from users where id = ${id} limit 1`;
      if (!u) throw new ApiError(404, "Usuário não encontrado.", "USER_NOT_FOUND");

      await sql`update refresh_tokens set revoked_at = now() where user_id = ${u.id} and revoked_at is null`;
      await audit(userId, "disconnect_user", String(u.id), { username: u.username }, ip);
      return reply.send({ ok: true, username: u.username });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/v1/admin/users/:id/toggle-disabled", async (request, reply) => {
    try {
      const { userId, ip } = await requireAdmin(request);
      const { id } = request.params as { id: string };
      if (!id || !ADMIN_UUID_RE.test(id)) throw new ApiError(400, "ID inválido.", "INVALID_USER");
      if (id === userId) throw new ApiError(400, "Você não pode desativar sua própria conta admin.", "CANNOT_DISABLE_SELF");

      const [u] = await sql`select id, username, role, is_disabled from users where id = ${id} limit 1`;
      if (!u) throw new ApiError(404, "Usuário não encontrado.", "USER_NOT_FOUND");
      if (u.role === "admin") throw new ApiError(403, "Não é permitido desativar outra conta admin.", "CANNOT_DISABLE_ADMIN");

      const body = (request.body ?? {}) as { disabled?: unknown };
      const nextDisabled = typeof body.disabled === "boolean" ? body.disabled : !Boolean(u.is_disabled);

      await sql`
        update users
        set is_disabled = ${nextDisabled},
            disabled_at = ${nextDisabled ? new Date() : null}
        where id = ${u.id}
      `;
      markUserDisabled(String(u.id), nextDisabled);
      if (nextDisabled) {
        await sql`update refresh_tokens set revoked_at = now() where user_id = ${u.id} and revoked_at is null`;
      }
      await audit(
        userId,
        nextDisabled ? "disable_user" : "enable_user",
        String(u.id),
        { username: u.username, disabled: nextDisabled },
        ip,
      );
      return reply.send({ ok: true, username: u.username, disabled: nextDisabled });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete("/v1/admin/users/:id", async (request, reply) => {
    try {
      const { userId, ip } = await requireAdmin(request);
      const { id } = request.params as { id: string };
      if (!id || !ADMIN_UUID_RE.test(id)) throw new ApiError(400, "ID inválido.", "INVALID_USER");
      if (id === userId) throw new ApiError(400, "Você não pode excluir sua própria conta admin.", "CANNOT_DELETE_SELF");

      const [u] = await sql`select id, username, role from users where id = ${id} limit 1`;
      if (!u) throw new ApiError(404, "Usuário não encontrado.", "USER_NOT_FOUND");
      if (u.role === "admin") throw new ApiError(403, "Não é permitido excluir outra conta admin.", "CANNOT_DELETE_ADMIN");

      await sql`delete from users where id = ${u.id}`;
      await audit(userId, "delete_user", String(u.id), { username: u.username }, ip);
      return reply.send({ ok: true, username: u.username });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
