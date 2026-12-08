import { useCallback, useEffect, useState } from "react";
import { Key2Line, StarLine } from "@mingcute/react";
import {
  billingFetch,
  formatRemainingTime,
  openBillingModal,
  type BillingStatus,
} from "@/features/billing/ui/SubscriptionGate";
import { SettingSection } from "../controls";
import { PlainPill, Tile, TileRow } from "./AccountTiles";

export function AccountSubscriptionSection() {
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const next = await billingFetch<BillingStatus>("/v1/billing/status");
      setStatus(next);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const onFocus = () => void load();
    const onActivated = () => void load();
    window.addEventListener("focus", onFocus);
    window.addEventListener("offy:subscription-activated", onActivated);
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 10_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("offy:subscription-activated", onActivated);
      window.clearInterval(id);
    };
  }, [load]);

  const subtitle = loadFailed && !status
    ? "Não foi possível carregar o status"
    : !status
      ? "Carregando status..."
      : status.lifetime
        ? "Acesso Vitalício — sem data de vencimento"
        : status.active && status.expiresAt
          ? `${formatRemainingTime(status.expiresAt, false)} · até ${new Date(status.expiresAt).toLocaleDateString("pt-BR")}`
          : "Nenhuma assinatura ativa";

  return (
    <SettingSection label="Assinatura">
      <TileRow
        tile={
          <Tile>
            <StarLine size={18} />
          </Tile>
        }
        title="OFFY Pro"
        description={subtitle}
        control={
          loadFailed && !status ? (
            <PlainPill label="Tentar novamente" onClick={() => void load()} />
          ) : !status?.lifetime ? (
            <PlainPill
              label={status?.active ? "Renovar / +Dias" : "Assinar"}
              onClick={() => openBillingModal()}
            />
          ) : null
        }
      />
      {!status?.lifetime ? (
        <TileRow
          tile={
            <Tile>
              <Key2Line size={18} />
            </Tile>
          }
          title="Resgatar key"
          description="Adicione mais dias à sua conta usando uma key OFFY"
          control={
            <PlainPill
              label="Resgatar"
              onClick={() => openBillingModal()}
            />
          }
        />
      ) : null}
    </SettingSection>
  );
}
