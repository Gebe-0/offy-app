// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/shared/api";
import {
  useSearchTracks,
  type UseSearchTracksResult,
} from "./useSearchTracks";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let latest: UseSearchTracksResult | null = null;

function Probe({
  query,
  enabled = true,
  debounceMs = 250,
}: {
  query: string;
  enabled?: boolean;
  debounceMs?: number;
}) {
  latest = useSearchTracks(query, { enabled, debounceMs });
  return null;
}

describe("useSearchTracks", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    latest = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not get stuck loading when runNow() runs before the debounce timer fires", async () => {
    const searchSpy = vi
      .spyOn(api, "search")
      .mockResolvedValue({ items: [] } as never);

    await act(async () => {
      root.render(<Probe query="daft" debounceMs={250} />);
    });
    expect(latest?.loading).toBe(true);

    await act(async () => {
      latest?.runNow();
    });
    expect(latest?.loading).toBe(false);
    expect(latest?.hasLoaded).toBe(true);
    expect(searchSpy).toHaveBeenCalledTimes(1);

    // Advancing past the original debounce window must not fire a stale duplicate request
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(latest?.loading).toBe(false);
    expect(searchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not refetch when results transition from non-empty to empty", async () => {
    const searchSpy = vi
      .spyOn(api, "search")
      .mockResolvedValueOnce({
        items: [
          {
            type: "track",
            id: "t1",
            title: "One More Time",
            artists: [{ id: "a1", name: "Daft Punk" }],
            durationMs: 320_000,
          },
        ],
      } as never)
      .mockResolvedValueOnce({ items: [] } as never);

    await act(async () => {
      root.render(<Probe query="daft" debounceMs={100} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(latest?.tracks).toHaveLength(1);
    expect(searchSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<Probe query="zzzzzz" debounceMs={100} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(latest?.tracks).toHaveLength(0);
    expect(latest?.loading).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(searchSpy).toHaveBeenCalledTimes(2);
  });

  it("clears loading and cancels pending debounce when disabled", async () => {
    const searchSpy = vi
      .spyOn(api, "search")
      .mockResolvedValue({ items: [] } as never);

    await act(async () => {
      root.render(<Probe query="daft" enabled debounceMs={250} />);
    });
    expect(latest?.loading).toBe(true);

    await act(async () => {
      root.render(<Probe query="daft" enabled={false} debounceMs={250} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(latest?.loading).toBe(false);
    expect(searchSpy).not.toHaveBeenCalled();
  });
});
