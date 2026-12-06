import Dialog from "@/shared/ui/Dialog";
import { DialogActions, DialogButton, DialogHeader } from "@/shared/ui";
import { LinkLine } from "@mingcute/react";
import { useTranslation } from "@/languages";
import { useUpdaterStore } from "../store/updaterStore";

export default function UpdateModal() {
  const { t } = useTranslation();
  const status = useUpdaterStore((state) => state.status);
  const error = useUpdaterStore((state) => state.error);
  const isDialogOpen = useUpdaterStore((state) => state.isDialogOpen);
  const updateInfo = useUpdaterStore((state) => state.updateInfo);
  const downloadProgress = useUpdaterStore((state) => state.downloadProgress);
  const startDownload = useUpdaterStore((state) => state.startDownload);
  const installUpdate = useUpdaterStore((state) => state.installUpdate);

  if (!updateInfo) return null;

  const isMandatoryOpen =
    isDialogOpen ||
    status === "available" ||
    status === "downloading" ||
    status === "downloaded" ||
    status === "error";

  const releaseTag = updateInfo.version.startsWith("v")
    ? updateInfo.version
    : `v${updateInfo.version}`;
  const changelogUrl = `https://github.com/Gebe-0/offy-app/releases/tag/${releaseTag}`;

  return (
    <Dialog
      open={isMandatoryOpen}
      onOpenChange={() => {
        // Mandatory update: cannot be dismissed or skipped
      }}
      maxWidth={360}
      zIndex={300}
    >
      <div className="flex flex-col gap-[16px] px-[20px] pb-[20px]">
        <DialogHeader
          title={
            status === "downloaded"
              ? t("updater.downloaded_title")
              : status === "downloading"
                ? t("updater.downloading_title")
                : status === "error"
                  ? t("updater.error_title")
                  : t("updater.modal_title")
          }
          description={
            status === "error" ? (
              <span>
                {error || t("updater.error_desc")}
              </span>
            ) : status === "downloading" ? (
              downloadProgress && downloadProgress.total > 0 ? (
                <span>
                  {`v${updateInfo.version} · ${downloadProgress.percent}% (${(downloadProgress.transferred / (1024 * 1024)).toFixed(1)} / ${(downloadProgress.total / (1024 * 1024)).toFixed(1)} MB)`}
                </span>
              ) : (
                <span>{`v${updateInfo.version}`}</span>
              )
            ) : status === "downloaded" ? (
              <span>
                {t("updater.downloaded_desc", { version: updateInfo.version })}
              </span>
            ) : (
              <>
                {t("updater.modal_desc", { version: updateInfo.version })}{" "}
                <a
                  href={changelogUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    e.preventDefault();
                    window.open(changelogUrl, "_blank", "noopener,noreferrer");
                  }}
                  className="inline-flex items-center gap-[3px] text-[#2383e2] hover:bg-[#2383e2]/10 dark:hover:bg-[#2383e2]/15 px-[5px] py-[1px] -mx-[3px] rounded-control font-[500] cursor-pointer align-baseline select-none transition-colors"
                >
                  <span>{t("updater.view_changelog")}</span>
                  <LinkLine size={12} className="inline shrink-0 opacity-80" />
                </a>
              </>
            )
          }
        />

        <DialogActions>
          {status === "downloaded" ? (
            <DialogButton
              variant="primary"
              onClick={() => void installUpdate()}
            >
              {t("updater.install_button")}
            </DialogButton>
          ) : (
            <DialogButton
              variant="primary"
              disabled={status === "downloading"}
              onClick={() => void startDownload()}
            >
              {status === "downloading"
                ? t("updater.downloading_title")
                : status === "error"
                  ? t("offline.try_again")
                  : t("updater.update_button")}
            </DialogButton>
          )}
        </DialogActions>
      </div>
    </Dialog>
  );
}
