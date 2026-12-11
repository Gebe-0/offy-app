import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthTokens } from "@/shared/contracts";

vi.mock("../requestSigner", () => ({
  signApiRequest: async () => ({ "x-offy-signature": "sig" }),
  syncServerTime: () => undefined,
}));
vi.mock("../baseUrl", () => ({ getApiBaseUrl: () => "https://api.test" }));
vi.mock("@/shared/ui/Toast", () => ({ showToast: () => undefined }));
vi.mock("@/shared/telemetry", () => ({
  telemetry: { trackNetwork: () => undefined },
}));

describe("executeRequest — 401 refresh with Electron masked session", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete (window as unknown as { offyElectron?: unknown }).offyElectron;
    vi.restoreAllMocks();
  });

  it("refreshes through main bridge and retries the request when refreshToken is empty in renderer", async () => {
    const initial: AuthTokens = {
      accessToken: "stale-access",
      refreshToken: "",
      accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      user: {
        id: "u1",
        email: "user@example.com",
        username: null,
        displayName: null,
        avatarUrl: null,
        passwordChangedAt: null,
        hasPassword: true,
        createdAt: "2026-03-01T00:00:00.000Z",
      },
    };
    const refreshed: AuthTokens = {
      ...initial,
      accessToken: "fresh-access",
    };
    const bridge = {
      get: vi.fn(() => initial),
      set: vi.fn(async (next: AuthTokens | null) => next),
      refresh: vi.fn(async () => ({
        outcome: "refreshed",
        session: refreshed,
      })),
      logout: vi.fn(async () => undefined),
      onChange: vi.fn(() => () => {}),
    };
    (window as unknown as { offyElectron: unknown }).offyElectron = {
      authSession: bridge,
    };

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: "UNAUTHORIZED" }), { status: 401 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    globalThis.fetch = fetchMock;

    vi.resetModules();
    const { executeRequest } = await import("./executeRequest");
    const result = await executeRequest({
      method: "GET",
      path: "/v1/me",
    });

    expect(result).toEqual({ ok: true });
    expect(bridge.refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(secondHeaders.Authorization).toBe("Bearer fresh-access");
  });
});
