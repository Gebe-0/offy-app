import { memo, useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { CheckFill, CloseLine, PlayFill } from "@mingcute/react";
import { useTranslation } from "@/languages";
import { Dialog, DialogActions, DialogButton, DialogHeader } from "@/shared/ui";
import { cn } from "@/shared/lib";
import { useGlideHeight } from "@/features/profile/ui/modules/useGlideHeight";
import IconSwap from "./IconSwap";

const MODAL_EASE = [0.22, 1, 0.36, 1] as const;

export type WaveDiscoveryMode = "familiar" | "balanced" | "fresh";

export interface WaveStyleOption {
  id: string;
  label: string | null;
  artist: { id: string | null; name: string };
  share: number;
}

export type WaveStylesStatus = "loading" | "ready" | "no_taste" | "failed";

export interface WaveSettingsModalProps {
  open: boolean;
  onClose: () => void;
  styleId: string | null;
  discovery: WaveDiscoveryMode;
  styles: WaveStyleOption[];
  stylesStatus?: WaveStylesStatus;
  starting?: boolean;
  onApply: (styleId: string | null, discovery: WaveDiscoveryMode) => void;
}

const BRAND_ACCENT = "var(--accent-brand-text)";
const SELECTED_TILE_CLASS =
  "bg-accent-brand/35 dark:bg-accent-brand/18 text-text-primary";
const IDLE_TILE_CLASS =
  "bg-fill text-text-secondary hover:bg-fill-hover hover:text-text-primary";

function StyleChip({
  selected,
  title,
  hint,
  meta,
  onSelect,
}: {
  selected: boolean;
  title: string;
  hint?: string;
  meta?: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      title={hint ? `${title} · ${hint}` : title}
      className={cn(
        "inline-flex max-w-full items-center rounded-full border-0 py-[7px] pl-[14px] pr-[14px] text-label font-[500] transition-[background-color,color,transform] duration-200 ease-out cursor-pointer active:scale-[0.96]",
        selected ? SELECTED_TILE_CLASS : IDLE_TILE_CLASS,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden transition-[width,margin,opacity,transform] duration-250 ease-[cubic-bezier(0.32,0.72,0,1)]",
          selected
            ? "mr-[6px] w-[14px] scale-100 opacity-100"
            : "mr-0 w-0 scale-50 opacity-0",
        )}
        style={{ color: BRAND_ACCENT }}
      >
        <CheckFill size={14} className="shrink-0" />
      </span>
      <span className="truncate text-text-primary">{title}</span>
      {meta && (
        <span className="ml-[6px] shrink-0 text-caption font-[400] text-text-tertiary">
          {meta}
        </span>
      )}
    </button>
  );
}

function parseStyleIds(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function WaveSettingsModal({
  open,
  onClose,
  styleId,
  discovery,
  styles,
  stylesStatus = "ready",
  starting = false,
  onApply,
}: WaveSettingsModalProps) {
  const { t } = useTranslation();
  const stylesStageRef = useGlideHeight<HTMLDivElement>();

  const [draftStyleIds, setDraftStyleIds] = useState<string[]>(() =>
    parseStyleIds(styleId),
  );
  const [draftDiscovery, setDraftDiscovery] =
    useState<WaveDiscoveryMode>(discovery);

  useEffect(() => {
    if (!open) return;
    setDraftStyleIds(parseStyleIds(styleId));
    setDraftDiscovery(discovery);
  }, [open, styleId, discovery]);

  useEffect(() => {
    if (stylesStatus !== "ready" || draftStyleIds.length === 0) return;
    const valid = new Set(styles.map((item) => item.id));
    const filtered = draftStyleIds.filter((id) => valid.has(id));
    if (filtered.length !== draftStyleIds.length) {
      setDraftStyleIds(filtered);
    }
  }, [stylesStatus, styles, draftStyleIds]);

  const toggleStyle = (id: string) => {
    setDraftStyleIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const discoveryOptions = [
    {
      value: "familiar",
      label: t("home.myWaveFamiliar"),
      caption: t("home.myWaveNewShare", { percent: 10 }),
    },
    {
      value: "balanced",
      label: t("home.myWaveBalanced"),
      caption: t("home.myWaveYourPace"),
    },
    {
      value: "fresh",
      label: t("home.myWaveFresh"),
      caption: t("home.myWaveNewShare", { percent: 70 }),
    },
  ] as const;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (!next && !starting ? onClose() : undefined)}
      maxWidth={440}
      className="pt-[20px]"
    >
      <button
        type="button"
        aria-label={t("common.close")}
        onClick={onClose}
        disabled={starting}
        className="absolute top-[12px] right-[12px] z-10 inline-flex h-[30px] w-[30px] cursor-pointer items-center justify-center rounded-[9px] border-0 bg-transparent p-0 text-text-tertiary transition-colors hover:bg-fill hover:text-text-primary disabled:pointer-events-none disabled:opacity-40"
      >
        <CloseLine size={17} />
      </button>

      <div className="flex flex-col gap-[18px] px-[20px] pb-[20px]">
        <DialogHeader
          className="pr-[28px]"
          title={t("home.myWaveTune")}
          description={t("home.myWaveTuneHint")}
        />

        <div className="flex flex-col gap-[10px]">
          <span className="text-label font-[500] text-text-primary">
            {t("home.myWaveStyles")}
          </span>

          <div ref={stylesStageRef} className="relative overflow-hidden">
            <AnimatePresence mode="popLayout" initial={false}>
              {stylesStatus === "loading" ? (
                <motion.div
                  key="styles-loading"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.16, ease: MODAL_EASE }}
                  className="flex flex-wrap gap-[8px]"
                  role="group"
                >
                  <StyleChip
                    selected={draftStyleIds.length === 0}
                    onSelect={() => setDraftStyleIds([])}
                    title={t("home.myWaveAuto")}
                  />
                  {[92, 74, 84, 78, 98].map((w, idx) => (
                    <span
                      key={idx}
                      aria-hidden
                      className="h-[34px] animate-pulse rounded-full bg-fill"
                      style={{ width: w }}
                    />
                  ))}
                </motion.div>
              ) : (
                <motion.div
                  key={`styles-${stylesStatus}`}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.26, ease: MODAL_EASE }}
                  className="flex flex-col gap-[10px]"
                >
                  <div className="flex flex-wrap gap-[8px]" role="group">
                    <StyleChip
                      selected={draftStyleIds.length === 0}
                      onSelect={() => setDraftStyleIds([])}
                      title={t("home.myWaveAuto")}
                    />
                    {styles.map((item) => {
                      const pct = Math.max(1, Math.round(item.share * 100));
                      return (
                        <StyleChip
                          key={item.id}
                          selected={draftStyleIds.includes(item.id)}
                          onSelect={() => toggleStyle(item.id)}
                          title={item.label || item.artist.name}
                          hint={item.label ? item.artist.name : undefined}
                          meta={`${pct}%`}
                        />
                      );
                    })}
                  </div>
                  {stylesStatus === "no_taste" ? (
                    <p className="m-0 text-caption text-text-tertiary">
                      {t("home.myWaveStylesEmpty")}
                    </p>
                  ) : stylesStatus === "failed" ? (
                    <p className="m-0 text-caption text-text-tertiary">
                      {t("home.myWaveStylesFailedAuto")}
                    </p>
                  ) : stylesStatus === "ready" && styles.length === 0 ? (
                    <p className="m-0 text-caption text-text-tertiary">
                      {t("home.myWaveOneStyle")}
                    </p>
                  ) : null}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        <div className="flex flex-col gap-[10px]">
          <span className="text-label font-[500] text-text-primary">
            {t("home.myWaveDiscovery")}
          </span>

          <div
            role="radiogroup"
            className="relative grid grid-cols-3 gap-[2px] rounded-item bg-fill/60 p-[2px]"
          >
            <span
              aria-hidden
              className="pointer-events-none absolute top-[2px] bottom-[2px] left-[2px] rounded-[10px] bg-accent-brand/20 dark:bg-accent-brand/12 transition-transform duration-250 ease-[cubic-bezier(0.32,0.72,0,1)]"
              style={{
                width: "calc((100% - 8px) / 3)",
                transform: `translateX(calc(${Math.max(
                  0,
                  discoveryOptions.findIndex((o) => o.value === draftDiscovery),
                )} * (100% + 2px)))`,
              }}
            />
            {discoveryOptions.map((option) => {
              const selected = draftDiscovery === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setDraftDiscovery(option.value)}
                  className={cn(
                    "relative z-10 cursor-pointer rounded-[10px] border-0 bg-transparent px-[10px] py-[6px] text-label font-[400] leading-[1.25] transition-colors duration-150",
                    selected
                      ? "text-text-primary"
                      : "text-text-secondary hover:text-text-primary",
                  )}
                >
                  <span className="block">{option.label}</span>
                  <span className="block text-caption font-[400] text-text-tertiary">
                    {option.caption}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <DialogActions className="flex-nowrap pt-[2px]">
          <DialogButton onClick={onClose} disabled={starting}>
            {t("common.cancel")}
          </DialogButton>
          <DialogButton
            variant="primary"
            aria-busy={starting}
            className={starting ? "pointer-events-none" : undefined}
            onClick={() => {
              if (!starting) {
                onApply(
                  draftStyleIds.length > 0 ? draftStyleIds.join(",") : null,
                  draftDiscovery,
                );
              }
            }}
          >
            <IconSwap loading={starting}>
              <PlayFill size={16} />
            </IconSwap>
            <span>{t("home.myWavePlay")}</span>
          </DialogButton>
        </DialogActions>
      </div>
    </Dialog>
  );
}

export default memo(WaveSettingsModal);
