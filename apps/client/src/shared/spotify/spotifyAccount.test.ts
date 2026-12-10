import { describe, expect, it, vi } from "vitest";
import { fetchUserSpotifyLikedTracks } from "./spotifyApi";
import { parseSpotifyUrl } from "@/features/library/services/import/sources/spotify/spotifyUrl";
import { isSpotifySignedIn } from "./spotifyAccount";
import { extractSpDc } from "../../../electron/spotify-ipc";

describe("Spotify Integration", () => {
  it("parses liked songs collection url correctly", () => {
    const result = parseSpotifyUrl(
      "https://open.spotify.com/collection/tracks",
    );
    expect(result.type).toBe("collection");
    expect(result.id).toBe("tracks");
  });

  it("parses spotify:liked uri correctly", () => {
    const result = parseSpotifyUrl("spotify:liked");
    expect(result.type).toBe("collection");
    expect(result.id).toBe("tracks");
  });

  it("parses standard spotify playlist url correctly", () => {
    const result = parseSpotifyUrl(
      "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
    );
    expect(result.type).toBe("playlist");
    expect(result.id).toBe("37i9dQZF1DXcBWIGoYBM5M");
  });

  it("propagates a failed Spotify likes request instead of reporting an empty library", async () => {
    const failure = new Error("Spotify likes synchronization failed");
    vi.stubGlobal("window", {
      offyElectron: {
        spotifyAuth: { getLikedTracks: vi.fn().mockRejectedValue(failure) },
      },
    });
    try {
      await expect(fetchUserSpotifyLikedTracks()).rejects.toBe(failure);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("checks signed in state when empty", () => {
    expect(isSpotifySignedIn()).toBe(false);
  });

  it("extracts sp_dc correctly from raw and cookie headers", () => {
    expect(extractSpDc("AQD_sample_cookie_value_1234567890abcdef")).toBe(
      "AQD_sample_cookie_value_1234567890abcdef",
    );
    expect(
      extractSpDc(
        "sp_m=br; sp_dc=AQD_sample_cookie_value_1234567890abcdef; sp_landing=...",
      ),
    ).toBe("AQD_sample_cookie_value_1234567890abcdef");
    expect(
      extractSpDc('"sp_dc=AQD_sample_cookie_value_1234567890abcdef"'),
    ).toBe("AQD_sample_cookie_value_1234567890abcdef");
  });
});
