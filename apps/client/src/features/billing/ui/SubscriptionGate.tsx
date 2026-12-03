import { useCallback, useEffect, useState } from "react";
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

export default function SubscriptionGate() {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const logout = useAuthStore((s) => s.logout);
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [keyCode, setKeyCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [checkingOut, setCheckingOut] = useState<string | null>(null);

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
        setPlans(p.items ?? []);
      }
    } catch {
      // keep previous state on transient network error
    }
  }, [userId]);

  useEffect(() => {
    void refreshStatus();
    const onFocus = () => void refreshStatus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshStatus]);

  if (!userId || !status || status.active) return null;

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

  const handleCheckout = async (planCode: string) => {
    if (checkingOut) return;
    setCheckingOut(planCode);
    try {
      const { checkoutUrl } = await billingFetch<{ checkoutUrl: string }>(
        "/v1/billing/checkout",
        {
          method: "POST",
          body: JSON.stringify({ planCode }),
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
      setCheckingOut(null);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-[#09090b]/95 p-6 backdrop-blur-md">
      <div className="w-full max-w-[520px] rounded-[20px] border border-white/10 bg-[#111114] p-6 text-text-primary shadow-2xl">
        <div className="mb-5">
          <h2 className="text-[22px] font-bold tracking-tight">
            Ative sua assinatura OFFY
          </h2>
          <p className="mt-1 text-body text-text-secondary">
            Escolha um plano com Pix ou Cartão (liberação instantânea) ou resgate uma key.
          </p>
        </div>

        {plans.length > 0 && (
          <div className="mb-5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {plans.map((plan) => (
              <button
                key={plan.code}
                type="button"
                disabled={checkingOut !== null}
                onClick={() => void handleCheckout(plan.code)}
                className="flex flex-col items-start justify-between rounded-[14px] border border-white/10 bg-white/[0.04] p-3.5 text-left transition-colors hover:border-accent-brand/60 hover:bg-white/[0.08] cursor-pointer disabled:opacity-50"
              >
                <span className="text-caption font-medium text-text-secondary">
                  {plan.label}
                </span>
                <span className="mt-2 text-[20px] font-bold text-text-primary">
                  R$ {(plan.priceCents / 100).toFixed(2).replace(".", ",")}
                </span>
                <span className="mt-2 text-caption font-semibold text-accent-brand-text">
                  {checkingOut === plan.code ? "Abrindo..." : "Assinar →"}
                </span>
              </button>
            ))}
          </div>
        )}

        <form onSubmit={handleRedeem} className="flex flex-col gap-2.5">
          <label className="text-caption font-medium text-text-secondary">
            Já tem uma key?
          </label>
          <div className="flex gap-2">
            <TextInput
              value={keyCode}
              onChange={(e) => setKeyCode(e.target.value.toUpperCase())}
              placeholder="OFFY-XXXX-XXXX-XXXX"
              className="flex-1 border-0 bg-white/[0.06] font-mono uppercase"
              disabled={busy}
            />
            <Button type="submit" disabled={busy || !keyCode.trim()}>
              {busy ? "Validando..." : "Resgatar"}
            </Button>
          </div>
        </form>

        <div className="mt-5 flex items-center justify-between border-t border-white/10 pt-4">
          <button
            type="button"
            onClick={() => void refreshStatus()}
            className="text-caption text-text-secondary hover:text-text-primary cursor-pointer"
          >
            Já paguei — verificar agora
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            className="text-caption text-text-tertiary hover:text-text-primary cursor-pointer"
          >
            Sair da conta
          </button>
        </div>
      </div>
    </div>
  );
}
