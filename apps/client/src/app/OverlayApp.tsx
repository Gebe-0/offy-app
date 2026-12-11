import { Component, useEffect, type ReactNode } from "react";
import { ThemeProvider } from "next-themes";
import GlobalTooltip from "@/shared/ui/GlobalTooltip";
import { OverlayPlayer } from "@/features/overlay/ui/OverlayPlayer";
import { getAuthSession } from "@/shared/api/auth-session";
import "./globals.css";

class OverlayErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  override componentDidCatch() {
    window.offyElectron?.closeOverlay?.();
  }

  override render() {
    return this.state.hasError ? null : this.props.children;
  }
}

export default function OverlayApp() {
  // In Electron, OverlayManager in the main process is the authoritative auth gate
  // (via bindAuthSource) and auth:get-session stays restricted to the main window.
  const isElectron =
    typeof window !== "undefined" && Boolean(window.offyElectron);
  const hasSession = isElectron || Boolean(getAuthSession());

  useEffect(() => {
    if (!hasSession) {
      window.offyElectron?.closeOverlay?.();
    }
  }, [hasSession]);

  if (!hasSession) {
    return null;
  }

  return (
    <OverlayErrorBoundary>
      <ThemeProvider
        attribute="data-theme"
        defaultTheme="dark"
        enableSystem={false}
        forcedTheme="dark"
      >
        <GlobalTooltip />
        <OverlayPlayer />
      </ThemeProvider>
    </OverlayErrorBoundary>
  );
}
