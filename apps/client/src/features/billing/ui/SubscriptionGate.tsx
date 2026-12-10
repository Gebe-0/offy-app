import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckFill, CloseLine, Key2Line, Refresh2Line } from "@mingcute/react";
import { useAuthStore } from "@/features/auth";
import pkg from "../../../../package.json";
import { getApiBaseUrl, getAuthSession } from "@/shared/api";
import {
  getValidAccessToken,
  refreshAuthSession,
} from "@/shared/api/auth-session";
import { getDeviceFingerprint } from "@/shared/api/deviceFingerprint";
import { Button, TextInput, showToast } from "@/shared/ui";

export interface BillingPlan {
  code: string;
  label: string;
  durationDays: number;
  priceCents: number;
}

export interface BillingStatus {
  active: boolean;
  lifetime: boolean;
  expiresAt: string | null;
  trialJustGranted?: boolean;
}

const OPEN_BILLING_EVENT = "offy:open-billing";

export function openBillingModal() {
  window.dispatchEvent(new CustomEvent(OPEN_BILLING_EVENT));
}

const BILLING_ERROR_MESSAGES: Record<string, string> = {
  KEY_INVALID: "Chave inválida. Verifique o código e tente novamente.",
  KEY_ALREADY_USED: "Esta chave já foi utilizada.",
  KEY_REVOKED: "Esta chave foi revogada.",
  ALREADY_LIFETIME: "Sua conta já possui acesso vitalício.",
  INVALID_PLAN: "Plano inválido ou indisponível no momento.",
  PAYMENT_UNAVAILABLE:
    "Pagamento indisponível no momento. Tente novamente em instantes.",
  PAYMENT_GATEWAY_ERROR:
    "Não foi possível iniciar o pagamento agora. Tente novamente.",
  TOO_MANY_REQUESTS: "Muitas tentativas. Aguarde um minuto e tente novamente.",
  UNAUTHORIZED: "Sua sessão expirou. Entre novamente no OFFY.",
};

function resolveBillingErrorMessage(err: unknown, fallback: string): string {
  const code =
    err &&
    typeof err === "object" &&
    typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : null;
  if (code && BILLING_ERROR_MESSAGES[code]) {
    return BILLING_ERROR_MESSAGES[code]!;
  }
  return fallback;
}

export async function billingFetch<T>(
  path: string,
  opts: RequestInit = {},
): Promise<T> {
  const deviceFingerprint = await getDeviceFingerprint();
  const run = async (token: string | undefined) =>
    fetch(`${getApiBaseUrl()}${path}`, {
      ...opts,
      credentials: "include",
      headers: {
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
        "X-Client-Version": pkg.version,
        ...(deviceFingerprint
          ? { "X-Device-Fingerprint": deviceFingerprint }
          : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...opts.headers,
      },
    });

  const initialToken =
    (await getValidAccessToken()) ?? getAuthSession()?.accessToken;
  let res = await run(initialToken);
  if (res.status === 401) {
    const refreshed = await refreshAuthSession().catch(() => null);
    const nextToken = refreshed?.accessToken ?? getAuthSession()?.accessToken;
    if (nextToken && nextToken !== initialToken) {
      res = await run(nextToken);
    }
  }

  const data = (await res.json().catch(() => ({}))) as T & {
    message?: string;
    code?: string;
  };
  if (!res.ok) {
    const error = new Error(data.code || `HTTP_${res.status}`) as Error & {
      code?: string;
    };
    error.code = data.code;
    throw error;
  }
  return data;
}

export function formatRemainingTime(
  expiresAt: string | null,
  lifetime: boolean,
): string {
  if (lifetime) return "Vitalício";
  if (!expiresAt) return "Sem assinatura";
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return "Expirada";
  const totalHours = Math.floor(ms / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return days > 0
    ? `${days}d ${hours}h restantes`
    : `${Math.max(1, hours)}h restantes`;
}

function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

function shortPlanTitle(plan: BillingPlan): string {
  return plan.label.replace(/\s*\([^)]*\)\s*/g, "").trim() || plan.label;
}

export default function SubscriptionGate() {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [selectedPlan, setSelectedPlan] = useState<string>("yearly");
  const [keyCode, setKeyCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const wasInactiveRef = useRef(false);
  const statusRequestIdRef = useRef(0);

  const loadPlans = useCallback(async () => {
    try {
      const p = await billingFetch<{ items: BillingPlan[] }>(
        "/v1/billing/plans",
      );
      const list = p.items ?? [];
      setPlans(list);
      if (list.length > 0) {
        setSelectedPlan((current) => {
          if (list.some((item) => item.code === current)) return current;
          return (
            (list.find((i) => i.code === "yearly") ?? list[0])?.code ?? current
          );
        });
      }
    } catch {
      // ignore transient error
    }
  }, []);

  const refreshStatus = useCallback(
    async (manual = false): Promise<BillingStatus | null> => {
      const requestId = ++statusRequestIdRef.current;
      if (!userId) {
        setStatus(null);
        return null;
      }
      if (manual) setVerifying(true);
      try {
        const [next] = await Promise.all([
          billingFetch<BillingStatus>("/v1/billing/status"),
          manual ? new Promise((r) => setTimeout(r, 450)) : Promise.resolve(),
        ]);
        if (requestId !== statusRequestIdRef.current) return null;
        setStatus(next);
        if (!next.active) {
          wasInactiveRef.current = true;
          void loadPlans();
          if (manual)
            showToast("Nenhuma assinatura ativa encontrada ainda.", "info");
        } else if (next.trialJustGranted) {
          wasInactiveRef.current = false;
          window.dispatchEvent(new CustomEvent("offy:subscription-activated"));
          showToast("Teste grátis de 24h ativado!", "success");
        } else if (wasInactiveRef.current) {
          wasInactiveRef.current = false;
          setManualOpen(false);
          window.dispatchEvent(new CustomEvent("offy:subscription-activated"));
          showToast(
            manual ? "Assinatura confirmada!" : "Assinatura ativada!",
            "success",
          );
        }
        return next;
      } catch (err) {
        if (requestId !== statusRequestIdRef.current) return null;
        const code =
          err &&
          typeof err === "object" &&
          typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : null;
        if (code === "ACCOUNT_DISABLED") {
          showToast("Esta conta foi desativada.", "error");
          void logout();
          return null;
        }
        if (code === "UNAUTHORIZED" || code === "HTTP_401") {
          showToast("Sua sessão foi encerrada. Entre novamente.", "info");
          void logout();
          return null;
        }
        if (manual) showToast("Erro ao verificar assinatura.", "error");
        return null;
      } finally {
        if (manual && requestId === statusRequestIdRef.current)
          setVerifying(false);
      }
    },
    [userId, loadPlans, logout],
  );

  useEffect(() => {
    wasInactiveRef.current = false;
    setManualOpen(false);
    setStatus(null);
  }, [userId]);

  useEffect(() => {
    void refreshStatus();
    const onFocus = () => void refreshStatus();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshStatus();
    };
    const onOpen = () => {
      setManualOpen(true);
      void loadPlans();
    };
    const onSubRequired = () => void refreshStatus();
    const onAccountDisabled = () => {
      showToast("Esta conta foi desativada.", "error");
      void logout();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(OPEN_BILLING_EVENT, onOpen);
    window.addEventListener("offy:subscription-required", onSubRequired);
    window.addEventListener("offy:account-disabled", onAccountDisabled);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(OPEN_BILLING_EVENT, onOpen);
      window.removeEventListener("offy:subscription-required", onSubRequired);
      window.removeEventListener("offy:account-disabled", onAccountDisabled);
    };
  }, [refreshStatus, loadPlans, logout]);

  // Sincroniza em tempo real alterações do painel admin (dias, revogação, desativação, desconexão)
  useEffect(() => {
    if (!userId) return;
    const intervalMs = !status?.active || manualOpen ? 4000 : 10_000;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshStatus(false);
      }
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [userId, status?.active, manualOpen, refreshStatus]);

  useEffect(() => {
    if (!manualOpen || !status?.active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        setManualOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [manualOpen, status?.active]);

  if (!userId || (!status && !manualOpen)) return null;

  const isModalVisible = !status?.active || manualOpen;
  const canClose = Boolean(status?.active) && manualOpen;

  if (!isModalVisible) {
    return null;
  }

  const activePlan =
    plans.find((p) => p.code === selectedPlan) ?? plans[0] ?? null;

  const handleRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = keyCode.trim().toUpperCase();
    if (!clean || busy) return;
    setBusy(true);
    try {
      await billingFetch("/v1/billing/redeem", {
        method: "POST",
        body: JSON.stringify({ code: clean }),
      });
      setKeyCode("");
      showToast("Assinatura ativada com sucesso!", "success");
      window.dispatchEvent(new CustomEvent("offy:subscription-activated"));
      await refreshStatus();
      setManualOpen(false);
    } catch (err) {
      showToast(
        resolveBillingErrorMessage(err, "Chave inválida ou já usada."),
        "error",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCheckout = async () => {
    if (!activePlan || checkingOut) return;
    setCheckingOut(true);
    try {
      const { checkoutUrl } = await billingFetch<{ checkoutUrl: string }>(
        "/v1/billing/checkout",
        {
          method: "POST",
          body: JSON.stringify({ planCode: activePlan.code }),
        },
      );
      window.open(checkoutUrl, "_blank", "noopener,noreferrer");
      showToast(
        "Checkout aberto no navegador. Assim que confirmar, clique em Verificar.",
        "info",
      );
    } catch (err) {
      showToast(
        resolveBillingErrorMessage(
          err,
          "Erro ao iniciar checkout. Tente novamente.",
        ),
        "error",
      );
    } finally {
      setCheckingOut(false);
    }
  };

  const displayName = user?.displayName || user?.username || user?.email || "";

  return createPortal(
    <div
      className="fixed inset-0 z-[250] flex items-center justify-center p-5 backdrop-blur-xl"
      style={{
        background:
          "radial-gradient(ellipse at 50% 0%, rgba(255, 77, 79, 0.10), transparent 55%), rgba(8, 8, 10, 0.90)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="OFFY Pro"
        className="relative w-full max-w-[540px] overflow-hidden rounded-[22px] border border-white/[0.08] shadow-[0_32px_96px_rgba(0,0,0,0.75)]"
        style={{ background: "var(--surface, #111114)" }}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-white/[0.06] px-6 py-5">
          <div>
            <div className="flex items-center gap-2">
              <span
                className="inline-block h-2.5 w-2.5 rounded-full"
                style={{ background: "var(--accent, #ff4d4f)" }}
              />
              <span className="text-[11px] font-semibold tracking-[0.12em] text-white/50 uppercase">
                OFFY Pro
              </span>
            </div>
            <h1 className="mt-1.5 text-[21px] font-bold tracking-[-0.02em] text-white">
              {status?.active
                ? "Renovar ou estender assinatura"
                : "Ative sua assinatura"}
            </h1>
            <p className="mt-0.5 text-[13px] text-white/55">
              {status?.active
                ? `Tempo atual: ${formatRemainingTime(status.expiresAt, status.lifetime)} — os novos dias somam ao seu saldo.`
                : "Música sem anúncios, letras sincronizadas, Jam em tempo real e downloads offline."}
            </p>
          </div>
          {canClose ? (
            <button
              type="button"
              onClick={() => setManualOpen(false)}
              className="rounded-lg p-1.5 text-white/45 transition hover:bg-white/[0.06] hover:text-white"
              aria-label="Fechar"
            >
              <CloseLine size={18} />
            </button>
          ) : null}
        </div>

        {/* Body */}
        <div className="space-y-5 px-6 py-5">
          {/* Plans: 3 vertical cards side-by-side */}
          {plans.length > 0 && (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2.5">
                {plans.map((plan) => {
                  const isSelected = activePlan?.code === plan.code;
                  const isBest = plan.code === "yearly";
                  const perMonth =
                    plan.durationDays >= 60
                      ? formatBrl(
                          Math.round(
                            (plan.priceCents / plan.durationDays) * 30,
                          ),
                        )
                      : null;

                  return (
                    <button
                      key={plan.code}
                      type="button"
                      onClick={() => setSelectedPlan(plan.code)}
                      className={`relative flex flex-col justify-between rounded-[14px] border p-3.5 text-left transition-all ${
                        isSelected
                          ? "border-[var(--accent)] bg-white/[0.06]"
                          : "border-white/[0.07] bg-white/[0.02] hover:border-white/15 hover:bg-white/[0.04]"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-[13.5px] font-semibold text-white">
                          {shortPlanTitle(plan)}
                        </span>
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition ${
                            isSelected
                              ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                              : "border-white/20"
                          }`}
                        >
                          {isSelected && <CheckFill size={10} />}
                        </span>
                      </div>

                      <div className="mt-4">
                        <div className="text-[17px] font-bold tracking-[-0.02em] text-white tabular-nums">
                          {formatBrl(plan.priceCents)}
                        </div>
                        <div className="mt-1 text-[11.5px] text-white/45">
                          {plan.durationDays}{" "}
                          {plan.durationDays === 1 ? "dia" : "dias"}
                        </div>
                        <div className="mt-1.5 min-h-[16px]">
                          {isBest ? (
                            <span
                              className="inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold text-white"
                              style={{ background: "var(--accent, #ff4d4f)" }}
                            >
                              Melhor valor
                            </span>
                          ) : perMonth ? (
                            <span className="text-[11px] text-white/40">
                              {perMonth}/mês
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              <Button
                type="button"
                onClick={handleCheckout}
                disabled={checkingOut || !activePlan}
                className="h-11 w-full text-[13.5px] font-semibold"
              >
                {checkingOut
                  ? "Abrindo checkout..."
                  : activePlan
                    ? `Assinar ${shortPlanTitle(activePlan)} · ${formatBrl(activePlan.priceCents)}`
                    : "Assinar"}
              </Button>
            </div>
          )}

          {/* Divider */}
          <div className="flex items-center gap-3">
            <div className="h-px flex-1 bg-white/[0.07]" />
            <span className="text-[11px] font-medium text-white/40">
              ou resgate uma key
            </span>
            <div className="h-px flex-1 bg-white/[0.07]" />
          </div>

          {/* Redeem key */}
          <form onSubmit={handleRedeem} className="flex gap-2">
            <div className="relative flex-1">
              <Key2Line
                size={15}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-white/35"
              />
              <TextInput
                value={keyCode}
                onChange={(e) => setKeyCode(e.target.value)}
                placeholder="OFFY-XXXX-XXXX-XXXX"
                className="w-full pl-9 font-mono text-[13px] tracking-wider uppercase"
              />
            </div>
            <Button
              type="submit"
              variant="secondary"
              disabled={busy || !keyCode.trim()}
              className="px-4 text-[13px]"
            >
              {busy ? "Ativando..." : "Ativar"}
            </Button>
          </form>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-white/[0.06] bg-black/25 px-6 py-3 text-[12px] text-white/45">
          <span className="truncate">
            Logado como{" "}
            <strong className="font-medium text-white/75">{displayName}</strong>
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={verifying}
              onClick={() => void refreshStatus(true)}
              className="inline-flex items-center gap-1.5 text-white/65 transition hover:text-white disabled:opacity-60"
            >
              <Refresh2Line
                size={13}
                className={verifying ? "animate-spin" : ""}
              />
              {verifying ? "Verificando..." : "Verificar"}
            </button>
            {!canClose && (
              <>
                <span className="text-white/15">•</span>
                <button
                  type="button"
                  onClick={() => void logout()}
                  className="text-white/50 transition hover:text-white"
                >
                  Sair
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
