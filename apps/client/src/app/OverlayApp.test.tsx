import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("./globals.css", () => ({}));
vi.mock("@/features/covers/ui/CoverImage", () => ({ default: () => null }));

import OverlayApp from "./OverlayApp";
import { setAuthSession } from "@/shared/api/auth-session";

describe("OverlayApp", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    delete window.offyElectron;
    setAuthSession(null);
    localStorage.clear();
    if (!window.matchMedia) {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete window.offyElectron;
    setAuthSession(null);
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("mounts OverlayPlayer in Electron even when authSession.get returns null due to isMainWindowFrame", async () => {
    const authGet = vi.fn(() => null);
    const closeOverlay = vi.fn();
    const overlayReady = vi.fn();

    window.offyElectron = {
      platform: "win32",
      authSession: {
        get: authGet,
        getAsync: vi.fn(async () => null),
        set: vi.fn(async () => {}),
        clear: vi.fn(async () => {}),
        refresh: vi.fn(async () => ({ outcome: "failed", session: null })),
        isEphemeral: vi.fn(async () => false),
        onChange: vi.fn(() => () => {}),
      },
      closeOverlay,
      overlayReady,
      getOverlayInitialState: vi.fn(async () => null),
      onOverlayState: vi.fn(() => () => {}),
      onOverlayVisibility: vi.fn(() => () => {}),
      sendOverlayAction: vi.fn(),
    } as never;

    await act(async () => {
      root.render(<OverlayApp />);
    });
    await act(async () => {
      vi.advanceTimersByTime(10);
      await Promise.resolve();
    });

    expect(closeOverlay).not.toHaveBeenCalled();
    expect(authGet).not.toHaveBeenCalled();
    expect(overlayReady).toHaveBeenCalledTimes(1);
    expect(container.innerHTML).not.toBe("");
  });

  it("renders nothing in browser mode when there is no stored session", async () => {
    await act(async () => {
      root.render(<OverlayApp />);
    });
    await act(async () => {
      vi.advanceTimersByTime(10);
      await Promise.resolve();
    });

    expect(container.innerHTML).toBe("");
  });

  it("mounts OverlayPlayer in browser mode when offy_auth_session exists in localStorage", async () => {
    localStorage.setItem(
      "offy_auth_session",
      JSON.stringify({
        accessToken: "test-access",
        refreshToken: "test-refresh",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        user: { id: "u1", username: "tester" },
      }),
    );

    await act(async () => {
      root.render(<OverlayApp />);
    });
    await act(async () => {
      vi.advanceTimersByTime(10);
      await Promise.resolve();
    });

    expect(container.innerHTML).not.toBe("");
  });
});
