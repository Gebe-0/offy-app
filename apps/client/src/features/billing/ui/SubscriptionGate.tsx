import { useCallback, useEffect, useRef, useState } from "react";
import { CheckFill, CloseLine, Copy2Line, Key2Line, Refresh2Line } from "@mingcute/react";
import { useAuthStore } from "@/features/auth";
import { getApiBaseUrl, getAuthSession } from "@/shared/api";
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
}

interface PixPayment {
  paymentId: string;
  qrCode: string;
  qrCodeBase64: string;
  expiresAt: string;
  amountCents: number;
  planLabel: string;
}

const OPEN_BILLING_EVENT = "offy:open-billing";

export function openBillingModal() {
  window.dispatchEvent(new CustomEvent(OPEN_BILLING_EVENT));
}

export async function billingFetch<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const token = getAuthSession()?.accessToken;
  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & {
    message?: string;
    code?: string;
  };
  if (!res.ok) {
    throw new Error(data.message || data.code || `Erro ${res.status}`);
  }
  return data;
}

export function formatRemainingTime(expiresAt: string | null, lifetime: boolean): string {
  if (lifetime) return "Vitalício";
  if (!expiresAt) return "Sem assinatura";
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return "Expirada";
  const totalHours = Math.floor(ms / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return days > 0 ? `${days}d ${hours}h restantes` : `${Math.max(1, hours)}h restantes`;
}

function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

export default function SubscriptionGate() {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const wasInactiveRef = useRef(false);
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [selectedPlan, setSelectedPlan] = useState<string>("yearly");
  const [keyCode, setKeyCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  const [generatingPix, setGeneratingPix] = useState(false);
  const [pix, setPix] = useState<PixPayment | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const pixBaselineRef = useRef<string | null>(null);

  const loadPlans = useCallback(async () => {
    try {
      const p = await billingFetch<{ items: BillingPlan[] }>("/v1/billing/plans");
      const list = p.items ?? [];
      setPlans(list);
      if (list.length > 0 && !list.some((item) => item.code === selectedPlan)) {
        const preferred = list.find((i) => i.code === "yearly") ?? list[0];
        if (preferred) setSelectedPlan(preferred.code);
      }
    } catch {
      // ignore transient error
    }
  }, [selectedPlan]);

  const refreshStatus = useCallback(async (): Promise<BillingStatus | null> => {
    if (!userId) {
      setStatus(null);
      return null;
    }
    try {
      const next = await billingFetch<BillingStatus>("/v1/billing/status");
      setStatus(next);
      if (!next.active) {
        wasInactiveRef.current = true;
        void loadPlans();
      } else if (wasInactiveRef.current) {
        wasInactiveRef.current = false;
        window.location.reload();
      }
      return next;
    } catch {
      return null;
    }
  }, [userId, loadPlans]);

  useEffect(() => {
    void refreshStatus();
    const onFocus = () => void refreshStatus();
    const onOpen = () => {
      setPix(null);
      setManualOpen(true);
      void loadPlans();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener(OPEN_BILLING_EVENT, onOpen);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(OPEN_BILLING_EVENT, onOpen);
    };
  }, [refreshStatus, loadPlans]);

  // Poll every 3s while PIX QR code is open
  useEffect(() => {
    if (!pix) return;
    const timer = window.setInterval(async () => {
      const next = await refreshStatus();
      if (!next) return;
      const changed =
        (next.active && pixBaselineRef.current === "__inactive__") ||
        (next.expiresAt && next.expiresAt !== pixBaselineRef.current);
      if (changed) {
        setPix(null);
        setManualOpen(false);
        showToast("Pagamento PIX confirmado! Assinatura atualizada.", "success");
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [pix, refreshStatus]);

  if (!userId || !status) return null;

  const msLeft = status.expiresAt
    ? new Date(status.expiresAt).getTime() - Date.now()
    : 0;
  const showExpiringBanner =
    status.active &&
    !status.lifetime &&
    msLeft > 0 &&
    msLeft <= 3 * 86_400_000 &&
    !bannerDismissed &&
    !manualOpen;

  const isModalVisible = !status.active || manualOpen;
  const canClose = status.active && manualOpen;

  if (!isModalVisible) {
    if (!showExpiringBanner) return null;
    return (
      <div className="pointer-events-none fixed inset-x-0 top-3 z-[120] flex justify-center px-4">
        <div
          className="pointer-events-auto flex items-center gap-3 rounded-full border border-white/10 px-4 py-1.5 text-[12px] text-white/90 shadow-xl backdrop-blur-md"
          style={{ background: "rgba(18, 18, 22, 0.92)" }}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
          <span>
            Sua assinatura vence em{" "}
            <strong className="font-semibold text-white">
              {formatRemainingTime(status.expiresAt, false).replace(" restantes", "")}
            </strong>
          </span>
          <button
            type="button"
            onClick={() => openBillingModal()}
            className="rounded-full bg-[var(--accent)] px-2.5 py-0.5 text-[11px] font-semibold text-white transition hover:opacity-90"
          >
            Renovar
          </button>
          <button
            type="button"
            onClick={() => setBannerDismissed(true)}
            className="text-white/40 transition hover:text-white/80"
            aria-label="Fechar aviso"
          >
            <CloseLine size={14} />
          </button>
        </div>
      </div>
    );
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
      await refreshStatus();
      setManualOpen(false);
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Chave inválida ou já usada.",
        "error",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleGeneratePix = async () => {
    if (!activePlan || generatingPix) return;
    setGeneratingPix(true);
    try {
      pixBaselineRef.current = status.active
        ? (status.expiresAt ?? "__active__")
        : "__inactive__";
      const data = await billingFetch<PixPayment>("/v1/billing/pix", {
        method: "POST",
        body: JSON.stringify({ planCode: activePlan.code }),
      });
      setPix(data);
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Erro ao gerar QR Code PIX.",
        "error",
      );
    } finally {
      setGeneratingPix(false);
    }
  };

  const handleCheckoutCard = async () => {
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
        err instanceof Error ? err.message : "Erro ao iniciar checkout.",
        "error",
      );
    } finally {
      setCheckingOut(false);
    }
  };

  const handleCopyPix = async () => {
    if (!pix) return;
    try {
      await navigator.clipboard.writeText(pix.qrCode);
      showToast("Código PIX copiado!", "success");
    } catch {
      showToast("Não foi possível copiar o código PIX.", "error");
    }
  };

  const displayName = user?.displayName || user?.username || user?.email || "";

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-5 backdrop-blur-xl"
      style={{
        background:
          "radial-gradient(ellipse at 50% 0%, rgba(255, 77, 79, 0.10), transparent 55%), rgba(8, 8, 10, 0.90)",
      }}
    >
      <div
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
              {pix
                ? "Pague com PIX"
                : status.active
                  ? "Renovar ou estender assinatura"
                  : "Ative sua assinatura"}
            </h1>
            <p className="mt-0.5 text-[13px] text-white/55">
              {pix
                ? "Escaneie o QR Code ou copie o código. A liberação é automática."
                : status.active
                  ? `Tempo atual: ${formatRemainingTime(status.expiresAt, status.lifetime)} — os novos dias somam ao seu saldo.`
                  : "Música sem anúncios, letras sincronizadas, Jam em tempo real e downloads offline."}
            </p>
          </div>
          {canClose ? (
            <button
              type="button"
              onClick={() => {
                setPix(null);
                setManualOpen(false);
              }}
              className="rounded-lg p-1.5 text-white/45 transition hover:bg-white/[0.06] hover:text-white"
              aria-label="Fechar"
            >
              <CloseLine size={18} />
            </button>
          ) : null}
        </div>

        {/* Body */}
        <div className="space-y-5 px-6 py-5">
          {pix ? (
            <div className="flex flex-col items-center gap-4 py-1">
              <div className="rounded-2xl bg-white p-3 shadow-lg">
                <img
                  src={`data:image/png;base64,${pix.qrCodeBase64}`}
                  alt="QR Code PIX"
                  className="h-[196px] w-[196px] object-contain"
                />
              </div>

              <div className="text-center">
                <div className="text-[16px] font-bold text-white tabular-nums">
                  {formatBrl(pix.amountCents)} — {pix.planLabel}
                </div>
                <div className="mt-1 flex items-center justify-center gap-2 text-[12px] text-white/50">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                  Aguardando confirmação automática (expira em 30 min)
                </div>
              </div>

              <div className="flex w-full gap-2">
                <Button
                  type="button"
                  onClick={handleCopyPix}
                  className="h-10 flex-1 gap-1.5 text-[13px] font-semibold"
                >
                  <Copy2Line size={15} />
                  Copiar código PIX
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setPix(null)}
                  className="h-10 px-4 text-[13px]"
                >
                  Voltar
                </Button>
              </div>
            </div>
          ) : (
            <>
              {/* Plans list */}
              {plans.length > 0 && (
                <div className="space-y-2">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {plans.map((plan) => {
                      const isSelected = activePlan?.code === plan.code;
                      const isBest = plan.code === "yearly";
                      const perMonth =
                        plan.durationDays >= 60
                          ? formatBrl(Math.round((plan.priceCents / plan.durationDays) * 30))
                          : null;

                      return (
                        <button
                          key={plan.code}
                          type="button"
                          onClick={() => setSelectedPlan(plan.code)}
                          className={`group relative flex items-center justify-between rounded-[14px] border px-4 py-3 text-left transition-all ${
                            isSelected
                              ? "border-[var(--accent)] bg-white/[0.06]"
                              : "border-white/[0.07] bg-white/[0.02] hover:border-white/15 hover:bg-white/[0.04]"
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-[13.5px] font-semibold text-white">
                                {plan.label}
                              </span>
                              {isBest && (
                                <span
                                  className="rounded-full px-2 py-0.5 text-[10px] font-semibold text-white"
                                  style={{ background: "var(--accent, #ff4d4f)" }}
                                >
                                  Melhor valor
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-white/45">
                              {plan.durationDays}{" "}
                              {plan.durationDays === 1 ? "dia" : "dias"}
                              {perMonth ? ` · ${perMonth}/mês` : ""}
                            </div>
                          </div>

                          <div className="flex items-center gap-2.5 pl-2">
                            <span className="text-[14.5px] font-bold text-white tabular-nums">
                              {formatBrl(plan.priceCents)}
                            </span>
                            <span
                              className={`flex h-4 w-4 items-center justify-center rounded-full border transition ${
                                isSelected
                                  ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                                  : "border-white/20"
                              }`}
                            >
                              {isSelected && <CheckFill size={10} />}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex gap-2 pt-1">
                    <Button
                      type="button"
                      onClick={handleGeneratePix}
                      disabled={generatingPix || !activePlan}
                      className="h-11 flex-1 text-[13.5px] font-semibold"
                    >
                      {generatingPix
                        ? "Gerando PIX..."
                        : activePlan
                          ? `Pagar com PIX · ${formatBrl(activePlan.priceCents)}`
                          : "Pagar com PIX"}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={handleCheckoutCard}
                      disabled={checkingOut || !activePlan}
                      className="h-11 px-4 text-[13px]"
                    >
                      {checkingOut ? "Abrindo..." : "Cartão"}
                    </Button>
                  </div>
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
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-white/[0.06] bg-black/25 px-6 py-3 text-[12px] text-white/45">
          <span className="truncate">
            Logado como <strong className="font-medium text-white/75">{displayName}</strong>
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void refreshStatus()}
              className="inline-flex items-center gap-1.5 text-white/60 transition hover:text-white"
            >
              <Refresh2Line size={13} />
              Verificar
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
    </div>
  );
}
