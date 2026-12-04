import { useCallback, useEffect, useState } from "react";
import { CheckFill, Key2Line, Refresh2Line } from "@mingcute/react";
import { useAuthStore } from "@/features/auth";
import { getApiBaseUrl, getAuthSession } from "@/shared/api";
import { Button, TextInput, showToast } from "@/shared/ui";

interface BillingPlan {
  code: string;
  label: string;
  durationDays: number;
  priceCents: number;
}

interface BillingStatus {
  active: boolean;
  lifetime: boolean;
  expiresAt: string | null;
}

async function billingFetch<T>(path: string, opts: RequestInit = {}): Promise<T> {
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
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [selectedPlan, setSelectedPlan] = useState<string>("yearly");
  const [keyCode, setKeyCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);

  const refreshStatus = useCallback(async () => {
    if (!userId) {
      setStatus(null);
      return;
    }
    try {
      const next = await billingFetch<BillingStatus>("/v1/billing/status");
      setStatus(next);
      if (!next.active) {
        const p = await billingFetch<{ items: BillingPlan[] }>("/v1/billing/plans");
        const list = p.items ?? [];
        setPlans(list);
        if (list.length > 0 && !list.some((item) => item.code === selectedPlan)) {
          const preferred = list.find((i) => i.code === "yearly") ?? list[0];
          if (preferred) setSelectedPlan(preferred.code);
        }
      }
    } catch {
      // keep previous state on transient network error
    }
  }, [userId, selectedPlan]);

  useEffect(() => {
    void refreshStatus();
    const onFocus = () => void refreshStatus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshStatus]);

  if (!userId || !status || status.active) return null;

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
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Chave inválida ou já usada.",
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
        "Finalize o pagamento no navegador. Sua assinatura será liberada automaticamente.",
        "info",
      );
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Não foi possível abrir o checkout.",
        "error",
      );
    } finally {
      setCheckingOut(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center overflow-y-auto bg-bg-canvas/95 p-6 backdrop-blur-xl">
      <div className="w-full max-w-[560px] rounded-[24px] border border-white/[0.08] bg-bg-elevated p-7 text-text-primary shadow-[0_24px_80px_rgba(0,0,0,0.65)]">
        {/* Header */}
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="mb-2 inline-flex items-center gap-2 rounded-full bg-fill px-3 py-1 text-[11px] font-semibold tracking-[0.08em] text-text-secondary uppercase">
              <span
                className="h-[6px] w-[6px] rounded-full"
                style={{ backgroundColor: "var(--accent-brand-text)" }}
              />
              OFFY Pass
            </div>
            <h2 className="text-[24px] font-bold tracking-[-0.02em] text-text-primary">
              Escolha seu plano
            </h2>
            <p className="mt-1 text-[13px] leading-relaxed text-text-secondary">
              Liberação instantânea via Pix ou Cartão pelo Mercado Pago.
            </p>
          </div>
          {user?.username && (
            <span className="shrink-0 rounded-full bg-fill px-3 py-1 text-caption text-text-tertiary">
              @{user.username}
            </span>
          )}
        </div>

        {/* Plans */}
        {plans.length > 0 && (
          <div className="mt-6 flex flex-col gap-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {plans.map((plan) => {
                const isSelected = activePlan?.code === plan.code;
                const isYearly = plan.code === "yearly";
                const monthlyEq =
                  plan.durationDays >= 60
                    ? Math.round((plan.priceCents / plan.durationDays) * 30)
                    : null;

                return (
                  <button
                    key={plan.code}
                    type="button"
                    onClick={() => setSelectedPlan(plan.code)}
                    className={`relative flex flex-col justify-between rounded-[16px] border p-4 text-left transition-all duration-150 cursor-pointer ${
                      isSelected
                        ? "border-accent-brand bg-accent-brand/12 shadow-[0_0_0_1px_var(--accent-brand)]"
                        : "border-white/[0.07] bg-fill/60 hover:border-white/[0.16] hover:bg-fill"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] font-semibold text-text-secondary">
                        {plan.label.replace(/\s*\(.*?\)\s*/, "")}
                      </span>
                      {isSelected && (
                        <CheckFill
                          size={15}
                          style={{ color: "var(--accent-brand-text)" }}
                        />
                      )}
                    </div>

                    <div className="mt-3">
                      <div className="text-[22px] font-bold tracking-[-0.02em] tabular-nums text-text-primary">
                        {formatBrl(plan.priceCents)}
                      </div>
                      <div className="mt-0.5 text-[11px] text-text-tertiary">
                        {monthlyEq
                          ? `~${formatBrl(monthlyEq)}/mês`
                          : `${plan.durationDays} dias de acesso`}
                      </div>
                    </div>

                    {isYearly && (
                      <span
                        className="mt-3 inline-flex w-fit rounded-full px-2 py-0.5 text-[10px] font-semibold"
                        style={{
                          backgroundColor: "color-mix(in srgb, var(--accent-brand) 18%, transparent)",
                          color: "var(--accent-brand-text)",
                        }}
                      >
                        Melhor valor
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <Button
              type="button"
              disabled={!activePlan || checkingOut}
              onClick={() => void handleCheckout()}
              className="mt-1 h-[44px] w-full text-[14px] font-semibold"
            >
              {checkingOut
                ? "Abrindo Mercado Pago..."
                : activePlan
                  ? `Assinar ${activePlan.label.replace(/\s*\(.*?\)\s*/, "")} · ${formatBrl(activePlan.priceCents)}`
                  : "Assinar agora"}
            </Button>
          </div>
        )}

        {/* Divider */}
        <div className="my-6 flex items-center gap-3">
          <div className="h-px flex-1 bg-white/[0.08]" />
          <span className="text-[11px] font-medium text-text-tertiary">
            ou resgate uma chave
          </span>
          <div className="h-px flex-1 bg-white/[0.08]" />
        </div>

        {/* Key Redemption */}
        <form onSubmit={handleRedeem} className="flex items-center gap-2">
          <div className="relative flex-1">
            <Key2Line
              size={15}
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-text-tertiary"
            />
            <TextInput
              value={keyCode}
              onChange={(e) => setKeyCode(e.target.value.toUpperCase())}
              placeholder="OFFY-XXXX-XXXX-XXXX"
              className="w-full border border-white/[0.07] bg-fill pl-9 font-mono text-[13px] tracking-[0.06em] uppercase"
              disabled={busy}
            />
          </div>
          <Button
            type="submit"
            variant="outline"
            disabled={busy || !keyCode.trim()}
            className="h-[40px] shrink-0 px-4"
          >
            {busy ? "Validando..." : "Ativar"}
          </Button>
        </form>

        {/* Footer */}
        <div className="mt-6 flex items-center justify-between border-t border-white/[0.07] pt-4 text-caption">
          <button
            type="button"
            onClick={() => void refreshStatus()}
            className="inline-flex items-center gap-1.5 text-text-secondary transition-colors hover:text-text-primary cursor-pointer"
          >
            <Refresh2Line size={14} />
            <span>Já paguei — verificar agora</span>
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            className="text-text-tertiary transition-colors hover:text-text-primary cursor-pointer"
          >
            Sair da conta
          </button>
        </div>
      </div>
    </div>
  );
}
