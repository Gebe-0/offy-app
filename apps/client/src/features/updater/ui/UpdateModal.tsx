import Dialog from "@/shared/ui/Dialog";
import { DialogActions, DialogButton, DialogHeader } from "@/shared/ui";
import { useTranslation } from "@/languages";
import { useUpdaterStore } from "../store/updaterStore";

const MANUAL_DOWNLOAD_URL = "https://api.cloudfy.shop/download/windows";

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

  const openManualDownload = () => {
    window.open(MANUAL_DOWNLOAD_URL, "_blank", "noopener,noreferrer");
  };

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
              <span>
                {t("updater.modal_desc", { version: updateInfo.version })}
              </span>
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
          ) : status === "error" ? (
            <>
              <DialogButton onClick={openManualDownload}>
                {t("updater.download_manually")}
              </DialogButton>
              <DialogButton
                variant="primary"
                onClick={() => void startDownload()}
              >
                {t("offline.try_again")}
              </DialogButton>
            </>
          ) : (
            <DialogButton
              variant="primary"
              disabled={status === "downloading"}
              onClick={() => void startDownload()}
            >
              {status === "downloading"
                ? t("updater.downloading_title")
                : t("updater.update_button")}
            </DialogButton>
          )}
        </DialogActions>
      </div>
    </Dialog>
  );
}
