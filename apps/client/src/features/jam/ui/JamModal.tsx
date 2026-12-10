import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import UsersIcon from "~icons/ph/users-bold";
import { useTranslation } from "@/languages";
import { cn } from "@/shared/lib";
import Dialog from "@/shared/ui/Dialog";
import {
  DialogActions,
  DialogButton,
  DialogHeader,
  ToggleSwitch,
} from "@/shared/ui";
import { showToast } from "@/shared/ui";
import { usePlayerStore } from "@/features/player";
import { useJamStore } from "../store/jamStore";
import { CodeInput } from "./CodeInput";
import { INVITE_PANEL_WIDTH, JamInvitePanel } from "./JamInvitePanel";

const JAM_MODAL_WIDTH = 480;
const CARD_GAP = 12;
const EASE = [0.22, 1, 0.36, 1] as const;
const JAM_CARD_CLASS =
  "min-h-0 rounded-panel !rounded-[16px] bg-[#eeeef1] dark:bg-[#161618] shadow-[0_24px_80px_rgba(0,0,0,0.35)]";

export default function JamModal() {
  const { t } = useTranslation();
  const {
    isOpen,
    closeModal,
    code,
    isHost,
    isConnecting,
    error,
    allowGuestControl,
    participants,
    shareUrl,
    jamDeepLink,
    createJam,
    joinJam,
    leaveJam,
    updateSettings,
    inviteFriend,
  } = useJamStore();

  const currentTrack = usePlayerStore((s) => s.currentTrack);

  const [tab, setTab] = useState<"create" | "join">("create");
  const [inputCode, setInputCode] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!isOpen || !code) {
      setInviteOpen(false);
    }
  }, [isOpen, code]);

  const handleCopyCode = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(true);
      showToast.checkmark(t("jam.code_copied"));
      setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      showToast.error(t("jam.copy_code_failed"));
    }
  };

  const handleCopyLink = async () => {
    const linkToCopy = shareUrl || jamDeepLink;
    if (!linkToCopy) return;
    try {
      await navigator.clipboard.writeText(linkToCopy);
      setCopiedLink(true);
      showToast.checkmark(t("common.link_copied"));
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      showToast.error(t("profile.share_failed"));
    }
  };

  const handleJoinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputCode.trim()) return;
    const ok = await joinJam(inputCode);
    if (ok) {
      setInputCode("");
    }
  };

  const isConnected = Boolean(code);
  const showInvitePanel = isConnected && inviteOpen;
  const hostIndex = participants.findIndex((p) => p.isHost);
  const inviteButtonRowIndex = hostIndex >= 0 ? hostIndex : 0;

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (open) return;
        if (showInvitePanel) setInviteOpen(false);
        else closeModal();
      }}
      maxWidth={
        showInvitePanel
          ? JAM_MODAL_WIDTH + INVITE_PANEL_WIDTH + CARD_GAP
          : JAM_MODAL_WIDTH
      }
      backdropClassName="bg-black/40 !backdrop-blur-none"
      className="!overflow-visible !rounded-none !bg-transparent p-0 !shadow-none !backdrop-blur-none !backdrop-saturate-100 transition-[max-width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
    >
      <div className="flex min-h-0 flex-1 items-stretch">
        <div
          className={cn(
            JAM_CARD_CLASS,
            "relative flex shrink-0 flex-col overflow-hidden",
          )}
          style={{
            width: Math.min(
              JAM_MODAL_WIDTH,
              viewportWidth -
                32 -
                (showInvitePanel ? INVITE_PANEL_WIDTH + CARD_GAP : 0),
            ),
            transition: "width 300ms cubic-bezier(0.22, 1, 0.36, 1)",
          }}
        >
          <div className="flex flex-col gap-[16px] px-[20px] pt-[20px] pb-[20px] overflow-y-auto">
            <DialogHeader
              title={t(isConnected ? "jam.active_title" : "jam.title")}
              description={
                isConnected
                  ? isHost
                    ? t("jam.host_description")
                    : t("jam.guest_description")
                  : t("jam.description")
              }
            />

            {error && (
              <div className="rounded-[10px] bg-red-500/10 border border-red-500/20 px-[12px] py-[8px] text-[13px] text-red-400">
                {error}
              </div>
            )}

            {!isConnected ? (
              <>
                {/* Abas Criar / Entrar */}
                <div className="flex p-[4px] rounded-item bg-fill">
                  <button
                    type="button"
                    onClick={() => {
                      setTab("create");
                      useJamStore.setState({ error: null });
                    }}
                    className={`flex-1 h-[34px] rounded-[9px] text-body font-[500] transition-all cursor-pointer border-none ${
                      tab === "create"
                        ? "bg-fill-hover text-text-primary"
                        : "bg-transparent text-text-secondary hover:text-text-primary"
                    }`}
                  >
                    {t("jam.create_room")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTab("join");
                      useJamStore.setState({ error: null });
                    }}
                    className={`flex-1 h-[34px] rounded-[9px] text-body font-[500] transition-all cursor-pointer border-none ${
                      tab === "join"
                        ? "bg-fill-hover text-text-primary"
                        : "bg-transparent text-text-secondary hover:text-text-primary"
                    }`}
                  >
                    {t("jam.join_with_code")}
                  </button>
                </div>

                {tab === "create" ? (
                  <div className="flex flex-col gap-[16px] py-[6px]">
                    <p className="text-[13.5px] text-text-secondary leading-relaxed">
                      {t("jam.create_hint")}
                    </p>
                    <DialogActions className="mt-[4px]">
                      <DialogButton type="button" onClick={closeModal}>
                        {t("common.cancel")}
                      </DialogButton>
                      <DialogButton
                        type="button"
                        variant="primary"
                        loading={isConnecting}
                        onClick={() => void createJam()}
                      >
                        {t("jam.start")}
                      </DialogButton>
                    </DialogActions>
                  </div>
                ) : (
                  <form
                    onSubmit={handleJoinSubmit}
                    className="flex flex-col gap-[20px] py-[10px]"
                  >
                    <div className="flex flex-col items-center gap-[8px]">
                      <span className="text-[12px] uppercase font-semibold tracking-wider text-text-secondary">
                        {t("jam.enter_code")}
                      </span>
                      <CodeInput
                        value={inputCode}
                        onChange={(val) => {
                          setInputCode(val);
                          if (error) useJamStore.setState({ error: null });
                        }}
                        onComplete={(val) => {
                          void joinJam(val).then((ok) => {
                            if (ok) setInputCode("");
                          });
                        }}
                        disabled={isConnecting}
                      />
                      <span className="text-[12px] text-text-secondary/70">
                        {t("jam.join_hint")}
                      </span>
                    </div>
                    <DialogActions className="mt-[6px]">
                      <DialogButton type="button" onClick={closeModal}>
                        {t("common.cancel")}
                      </DialogButton>
                      <DialogButton
                        type="submit"
                        variant="primary"
                        loading={isConnecting}
                        disabled={inputCode.trim().length !== 6}
                      >
                        {t("jam.join_room")}
                      </DialogButton>
                    </DialogActions>
                  </form>
                )}
              </>
            ) : (
              /* Estado Ativo da Jam */
              <div className="flex flex-col gap-[16px]">
                {/* Box com o código */}
                <div className="flex flex-col items-center justify-center p-[16px] rounded-[16px] bg-fill border border-border-white-alpha-14">
                  <span className="text-[11px] uppercase tracking-[0.1em] text-text-secondary mb-[4px]">
                    {t("jam.code")}
                  </span>
                  <div className="text-[34px] font-mono font-bold tracking-[0.22em] text-emerald-400 my-[4px] pl-[0.22em] select-all">
                    {code}
                  </div>
                  <div className="flex items-center gap-[8px] mt-[10px] w-full">
                    <button
                      type="button"
                      onClick={() => void handleCopyCode()}
                      className="flex-1 py-[8px] px-[12px] rounded-[8px] text-[13px] font-medium bg-fill-hover hover:bg-fill-strong transition-colors border-none text-text-primary cursor-pointer"
                    >
                      {t(
                        copiedCode
                          ? "profile.copied"
                          : "youtube_auth.copy_code",
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopyLink()}
                      className="flex-1 py-[8px] px-[12px] rounded-[8px] text-[13px] font-medium bg-fill-hover hover:bg-fill-strong transition-colors border-none text-text-primary cursor-pointer"
                    >
                      {t(copiedLink ? "common.link_copied" : "jam.copy_link")}
                    </button>
                  </div>
                </div>

                {/* Configuração de Permissões (Host) ou Status (Guest) */}
                {isHost ? (
                  <div className="flex items-center justify-between p-[12px] rounded-[12px] bg-fill border border-border-white-alpha-14">
                    <div className="flex flex-col gap-[2px]">
                      <span className="text-[13px] font-semibold text-text-primary">
                        {t("jam.guest_control")}
                      </span>
                      <span className="text-[11.5px] text-text-secondary leading-snug">
                        {t("jam.guest_control_hint")}
                      </span>
                    </div>
                    <ToggleSwitch
                      checked={allowGuestControl}
                      onChange={(checked) => void updateSettings(checked)}
                    />
                  </div>
                ) : (
                  <div className="flex items-center justify-between p-[10px] px-[12px] rounded-[10px] bg-fill border border-border-white-alpha-14">
                    <span className="text-[12px] text-text-secondary">
                      {t("jam.control_permission")}
                    </span>
                    <span
                      className={`text-[12px] font-semibold ${
                        allowGuestControl
                          ? "text-emerald-400"
                          : "text-amber-400"
                      }`}
                    >
                      {t(
                        allowGuestControl
                          ? "jam.control_everyone"
                          : "jam.control_host_only",
                      )}
                    </span>
                  </div>
                )}

                {/* Lista de Participantes */}
                <div className="flex flex-col gap-[8px]">
                  <div className="flex items-center justify-between px-[2px]">
                    <span className="text-[12px] font-semibold text-text-secondary uppercase tracking-wider">
                      {t("jam.participants", { count: participants.length })}
                    </span>
                    {currentTrack && (
                      <span className="text-[11.5px] text-emerald-400 font-medium truncate max-w-[220px]">
                        {t("jam.now_playing", { title: currentTrack.title })}
                      </span>
                    )}
                  </div>
                  <div className="max-h-[180px] overflow-y-auto flex flex-col gap-[6px] pr-[4px]">
                    {participants.map((p, idx) => (
                      <div
                        key={p.userId}
                        className="flex items-stretch gap-[8px]"
                      >
                        <div className="flex min-w-0 flex-1 items-center justify-between px-[10px] py-[8px] rounded-[10px] bg-fill">
                          <div className="flex min-w-0 items-center gap-[8px]">
                            {p.avatarUrl ? (
                              <img
                                src={p.avatarUrl}
                                alt={p.displayName || t("jam.member")}
                                className="w-[30px] h-[30px] shrink-0 rounded-full object-cover"
                              />
                            ) : (
                              <div className="w-[30px] h-[30px] shrink-0 rounded-full bg-fill-hover flex items-center justify-center text-[12px] font-bold text-text-primary">
                                {(p.displayName || t("jam.member"))
                                  .slice(0, 1)
                                  .toUpperCase()}
                              </div>
                            )}
                            <span className="truncate text-[13px] font-medium text-text-primary">
                              {p.displayName || t("jam.member")}
                            </span>
                          </div>
                          {p.isHost && (
                            <span className="ml-2 shrink-0 text-[10px] uppercase font-bold tracking-wider px-[7px] py-[2px] rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/25">
                              {t("jam.host")}
                            </span>
                          )}
                        </div>
                        {idx === inviteButtonRowIndex ? (
                          <button
                            type="button"
                            onClick={() => setInviteOpen((prev) => !prev)}
                            aria-label={t("jam.invite_friends")}
                            aria-expanded={showInvitePanel}
                            title={t("jam.invite_friends")}
                            className={cn(
                              "inline-flex w-[46px] shrink-0 cursor-pointer items-center justify-center rounded-[10px] border-0 transition-colors duration-150 active:scale-[0.96]",
                              showInvitePanel
                                ? "bg-accent-brand text-btn-primary-text"
                                : "bg-fill text-text-primary hover:bg-fill-hover",
                            )}
                          >
                            <UsersIcon className="size-[18px]" />
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>

                {/* Ações */}
                <DialogActions className="mt-[6px]">
                  <DialogButton type="button" onClick={closeModal}>
                    {t("common.close")}
                  </DialogButton>
                  <DialogButton
                    type="button"
                    variant="danger"
                    onClick={() => {
                      void leaveJam();
                      closeModal();
                    }}
                  >
                    {t(isHost ? "jam.end" : "jam.leave")}
                  </DialogButton>
                </DialogActions>
              </div>
            )}
          </div>
        </div>

        <AnimatePresence initial={false}>
          {showInvitePanel && code ? (
            <motion.aside
              key="jam-invite-panel"
              initial={{ width: 0 }}
              animate={{ width: INVITE_PANEL_WIDTH + CARD_GAP }}
              exit={{ width: 0 }}
              transition={{ duration: 0.3, ease: EASE }}
              className="flex min-h-0 shrink-0 justify-start"
              style={{ paddingLeft: CARD_GAP }}
            >
              <motion.div
                initial={{ opacity: 0, x: 24 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: 24 }}
                transition={{ duration: 0.3, ease: EASE }}
                className={cn(JAM_CARD_CLASS, "flex flex-col overflow-hidden")}
                style={{
                  width: INVITE_PANEL_WIDTH,
                  minWidth: INVITE_PANEL_WIDTH,
                }}
              >
                <JamInvitePanel
                  code={code}
                  participants={participants}
                  onInvite={inviteFriend}
                  onClose={() => setInviteOpen(false)}
                />
              </motion.div>
            </motion.aside>
          ) : null}
        </AnimatePresence>
      </div>
    </Dialog>
  );
}
