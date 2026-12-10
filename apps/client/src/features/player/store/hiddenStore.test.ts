import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, type HiddenItem } from "@/shared/api";
import { isHiddenTrack, useHiddenStore } from "./hiddenStore";

vi.mock("@/shared/api", () => ({
  getAuthSession: () => null,
  api: {
    listHidden: vi.fn(),
    hideFromRecommendations: vi.fn(),
    unhideFromRecommendations: vi.fn(),
  },
}));

const item = (
  kind: "track" | "artist",
  id: string,
  title: string,
  artist: string,
): HiddenItem => ({
  id: `${kind}-${id}`,
  kind,
  track: {
    id,
    title,
    artists: [{ id: null, name: artist }],
    durationMs: 180000,
  },
  createdAt: "2026-11-21T12:00:00.000Z",
});

describe("hiddenStore mutations", () => {
  const first = item("track", "1", "First", "Artist");
  const second = item("track", "2", "Second", "Artist");
  const third = item("track", "3", "Third", "Artist");

  beforeEach(async () => {
    vi.resetAllMocks();
    await useHiddenStore.getState().sync(null);
    vi.mocked(api.listHidden).mockResolvedValueOnce([first, second]);
    await useHiddenStore.getState().sync("alice");
  });

  it("does not add a late hide to the next account", async () => {
    const pending = deferred<HiddenItem>();
    vi.mocked(api.hideFromRecommendations).mockReturnValueOnce(pending.promise);
    const hiding = useHiddenStore.getState().hide("track", {
      id: "3",
      title: "Third",
      artist: "Artist",
    });
    vi.mocked(api.listHidden).mockResolvedValueOnce([]);
    await useHiddenStore.getState().sync("bob");
    pending.resolve(third);
    await hiding;

    expect(useHiddenStore.getState().items).toEqual([]);
  });

  it("rolls back only the failed restore, preserving concurrent mutations", async () => {
    const pending = deferred<void>();
    vi.mocked(api.unhideFromRecommendations)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(undefined);
    vi.mocked(api.hideFromRecommendations).mockResolvedValueOnce(third);
    const failed = useHiddenStore.getState().restore(first.id);
    await useHiddenStore.getState().restore(second.id);
    await useHiddenStore.getState().hide("track", {
      id: "3",
      title: "Third",
      artist: "Artist",
    });
    pending.reject(new Error("restore failed"));
    await expect(failed).rejects.toThrow("restore failed");

    expect(useHiddenStore.getState().items).toEqual([first, third]);
  });

  it("does not roll back into a new session of the same account", async () => {
    const pending = deferred<void>();
    vi.mocked(api.unhideFromRecommendations).mockReturnValueOnce(
      pending.promise,
    );
    const failed = useHiddenStore.getState().restore(first.id);
    await useHiddenStore.getState().sync(null);
    vi.mocked(api.listHidden).mockResolvedValueOnce([third]);
    await useHiddenStore.getState().sync("alice");
    pending.reject(new Error("restore failed"));
    await expect(failed).rejects.toThrow("restore failed");

    expect(useHiddenStore.getState().items).toEqual([third]);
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

describe("isHiddenTrack", () => {
  it("hides every version and upload of a hidden song, not other songs by that artist", () => {
    const hidden = [item("track", "yt1", "type london", "ONDA ANDAR")];
    expect(
      isHiddenTrack(
        { id: "sc:9", title: "Type London (Slowed)", artists: "ONDA ANDAR" },
        hidden,
      ),
    ).toBe(true);
    expect(
      isHiddenTrack(
        { id: "yt1", title: "anything", artists: "Someone" },
        hidden,
      ),
    ).toBe(true);
    expect(
      isHiddenTrack(
        { id: "yt2", title: "herons", artists: "ONDA ANDAR" },
        hidden,
      ),
    ).toBe(false);
  });

  it("hides every track of a hidden artist, including features", () => {
    const hidden = [item("artist", "yt1", "type london", "ONDA ANDAR")];
    expect(
      isHiddenTrack(
        { id: "yt2", title: "herons", artists: "onda andar" },
        hidden,
      ),
    ).toBe(true);
    expect(
      isHiddenTrack(
        { id: "yt3", title: "collab", artists: "BIA, ONDA ANDAR" },
        hidden,
      ),
    ).toBe(true);
    expect(
      isHiddenTrack(
        { id: "yt4", title: "Дворы", artists: "ssshhhiiittt!" },
        hidden,
      ),
    ).toBe(false);
  });

  it("hides reuploads that only name a hidden artist in the title", () => {
    const hidden = [item("artist", "sc:1", "Gloom Room", "Sematary")];
    const upload = (title: string) =>
      isHiddenTrack({ id: "sc:2", title, artists: "some uploader" }, hidden);
    expect(upload("Sematary - Gloom Room (prod. Ghost Mountain)")).toBe(true);
    expect(upload("SEMATARY & GHOST MOUNTAIN – BURIAL")).toBe(true);
    expect(upload("Gloom Room - Sematary type beat")).toBe(false);
    expect(upload("Sematary tribute")).toBe(false);
  });
});
