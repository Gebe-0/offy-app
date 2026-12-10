import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getValidAccessToken } from "@/shared/api/auth-session";

vi.mock("@/shared/api/auth-session", () => ({
  getValidAccessToken: vi.fn(),
  getAuthSession: () => null,
}));

vi.mock("@/shared/ui", () => ({
  showToast: { checkmark: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

// Player pulls canvas/lottie modules that jsdom does not support in headless node
vi.mock("@/features/player", () => ({
  playerEngine: {
    playTrack: vi.fn(async () => {}),
    setJamBridge: vi.fn(),
    skipNext: vi.fn(async () => {}),
    skipPrevious: vi.fn(async () => {}),
  },
  playerRuntime: {
    loadAndPlay: vi.fn(async () => {}),
    pause: vi.fn(),
    resume: vi.fn(),
    seek: vi.fn(),
  },
}));

vi.mock("@/features/player/store/playerStore", () => ({
  usePlayerStore: {
    getState: vi.fn(() => ({
      currentTrack: null,
      positionMs: 0,
      status: "idle",
      setPosition: vi.fn(),
    })),
    subscribe: vi.fn(),
  },
}));

import { useJamStore } from "./jamStore";

describe("jamStore", () => {
  beforeEach(() => {
    vi.mocked(getValidAccessToken).mockReset().mockResolvedValue(null);
    useJamStore.setState({
      code: null,
      isHost: false,
      isOpen: false,
      isConnecting: false,
      error: null,
      allowGuestControl: true,
      queue: [],
      participants: [],
      shareUrl: null,
      jamDeepLink: null,
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("handles invalid codes gracefully without throwing", async () => {
    const res = await useJamStore.getState().joinJam("xyz");
    expect(res).toBe(false);
    expect(useJamStore.getState().error).toBe(
      "Enter a Jam code with exactly 6 characters.",
    );
  });

  it("clears active jam session upon leaveJam", async () => {
    useJamStore.setState({
      code: "TEST99",
      isHost: true,
      participants: [
        {
          userId: "u1",
          username: "host",
          displayName: "Host User",
          isHost: true,
          joinedAt: Date.now(),
        },
      ],
    });

    await useJamStore.getState().leaveJam();

    const state = useJamStore.getState();
    expect(state.code).toBeNull();
    expect(state.isHost).toBe(false);
    expect(state.participants).toEqual([]);
  });

  it("does not open SSE when a pending ticket arrives after leaving", async () => {
    const ticket = deferred<Response>();
    const eventSource = vi.fn();
    vi.stubGlobal("EventSource", eventSource);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ room: { code: "TEST99", participants: [] } }),
        })
        .mockReturnValueOnce(ticket.promise)
        .mockResolvedValueOnce({ ok: true }),
    );
    vi.mocked(getValidAccessToken).mockResolvedValue("token");

    await useJamStore.getState().createJam();
    await useJamStore.getState().leaveJam();
    const json = vi.fn(async () => ({ ticket: "late" }));
    ticket.resolve({ ok: true, json } as unknown as Response);
    await ticket.promise;
    await Promise.resolve();

    expect(eventSource).not.toHaveBeenCalled();
    expect(useJamStore.getState().code).toBeNull();
  });

  it("does not toggle guest control while validating a missing token", async () => {
    const token = deferred<string | null>();
    vi.mocked(getValidAccessToken).mockReturnValueOnce(token.promise);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    useJamStore.setState({ code: "TEST99", isHost: true });

    const update = useJamStore.getState().updateSettings(false);
    expect(useJamStore.getState().allowGuestControl).toBe(true);
    token.resolve(null);
    await update;

    expect(useJamStore.getState().allowGuestControl).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not roll back guest control into another Jam", async () => {
    const response = deferred<Response>();
    const fetch = vi.fn().mockReturnValueOnce(response.promise);
    vi.stubGlobal("fetch", fetch);
    vi.mocked(getValidAccessToken).mockResolvedValueOnce("token");
    useJamStore.setState({ code: "TEST99", isHost: true });

    const update = useJamStore.getState().updateSettings(false);
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(useJamStore.getState().allowGuestControl).toBe(false);
    await useJamStore.getState().leaveJam();
    useJamStore.setState({
      code: "OTHER9",
      isHost: true,
      allowGuestControl: false,
    });
    response.reject(new Error("late failure"));
    await update;

    expect(useJamStore.getState().allowGuestControl).toBe(false);
  });

  it("does not interrupt a loading guest track when window focus polls a playing room", async () => {
    const { playerRuntime } = await import("@/features/player");
    const { usePlayerStore } =
      await import("@/features/player/store/playerStore");
    const track = {
      id: "track-1",
      title: "Song",
      artists: "Artist",
      durationMs: 180_000,
      coverUrl: "",
      playCount: 0,
    };
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: track,
      positionMs: 0,
      status: "loading",
      setPosition: vi.fn(),
    } as any);
    vi.mocked(playerRuntime!.resume).mockClear();
    vi.mocked(playerRuntime!.seek).mockClear();
    vi.mocked(getValidAccessToken).mockResolvedValueOnce("token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          ok: true,
          room: {
            code: "TEST99",
            hostId: "host-1",
            status: "playing",
            positionMs: 5000,
            updatedAt: Date.now(),
            currentTrack: track,
            allowGuestControl: true,
            queue: [],
            participants: [],
          },
        }),
      }),
    );

    useJamStore.setState({ code: "TEST99", isHost: false });
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();

    expect(playerRuntime!.resume).not.toHaveBeenCalled();
    expect(playerRuntime!.seek).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
