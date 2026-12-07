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
    window.linerElectron?.closeOverlay?.();
  }

  override render() {
    return this.state.hasError ? null : this.props.children;
  }
}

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
