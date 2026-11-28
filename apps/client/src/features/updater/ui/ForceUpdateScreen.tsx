import { LinkLine } from "@mingcute/react";
import { useUpdaterStore } from "../store/updaterStore";

export default function ForceUpdateScreen() {
  const forceUpdate = useUpdaterStore((state) => state.forceUpdate);
  if (!forceUpdate) return null;

  const url =
    forceUpdate.downloadUrl ||
    "https://github.com/Gebe-0/offy-app/releases/latest";

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="force-update-title"
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/85 backdrop-blur-md p-6 select-none"
    >
      <div className="w-full max-w-[400px] rounded-2xl border border-white/10 bg-[#141416] p-6 text-center shadow-2xl">
        <h2
          id="force-update-title"
          className="text-[18px] font-semibold text-white tracking-tight"
        >
          Atualização obrigatória
        </h2>
        <p className="mt-2 text-[13.5px] leading-relaxed text-white/65">
          Esta versão do OFFY não é mais suportada. Instale a versão mais
          recente ({forceUpdate.minVersion ? `v${forceUpdate.minVersion}` : "GitHub"})
          para continuar usando o aplicativo.
        </p>
        <button
          type="button"
          onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
          className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-white px-4 py-2.5 text-[13.5px] font-semibold text-black hover:bg-white/90 active:scale-[0.99] transition cursor-pointer border-0"
        >
          <span>Instalar versão mais recente no GitHub</span>
          <LinkLine size={15} className="shrink-0" />
        </button>
      </div>
    </div>
  );
}
