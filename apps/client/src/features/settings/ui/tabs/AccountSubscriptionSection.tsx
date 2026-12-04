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

  const load = useCallback(async () => {
    try {
      const next = await billingFetch<BillingStatus>("/v1/billing/status");
      setStatus(next);
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    void load();
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  const subtitle = !status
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
          !status?.lifetime ? (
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
