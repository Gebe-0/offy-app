import { useEffect } from "react";
import { ThemeProvider } from "next-themes";
import GlobalTooltip from "@/shared/ui/GlobalTooltip";
import { OverlayPlayer } from "@/features/overlay/ui/OverlayPlayer";
import { getAuthSession } from "@/shared/api/auth-session";
import { RootErrorBoundary } from "@/shared/ui";
import "./globals.css";

export default function OverlayApp() {
  const hasSession = Boolean(getAuthSession());

  useEffect(() => {
    if (!hasSession) {
      window.linerElectron?.closeOverlay?.();
    }
  }, [hasSession]);

  if (!hasSession) {
    return null;
  }

  return (
    <RootErrorBoundary>
      <ThemeProvider
        attribute="data-theme"
        defaultTheme="dark"
        enableSystem={false}
        forcedTheme="dark"
      >
        <GlobalTooltip />
        <OverlayPlayer />
      </ThemeProvider>
    </RootErrorBoundary>
  );
}
