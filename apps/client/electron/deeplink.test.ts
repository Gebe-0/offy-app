import { describe, expect, it } from "vitest";
import { findDeeplinkArg, parseDeeplink } from "./deeplink";

describe("parseDeeplink", () => {
  it("accepts real share targets", () => {
    expect(parseDeeplink("offy://artist?id=UCGtGpOIGHfRu1KYL9pi-mNQ")).toEqual(
      {
        type: "artist",
        id: "UCGtGpOIGHfRu1KYL9pi-mNQ",
      },
    );
    expect(parseDeeplink("offy://album?id=MPREb_xCxkOKReFZv")).toEqual({
      type: "album",
      id: "MPREb_xCxkOKReFZv",
    });
    expect(
      parseDeeplink("offy://playlist?id=VLPLD8jNKEyHYB2DHh5vXSI4USLFo29vzUYl"),
    ).toEqual({ type: "playlist", id: "VLPLD8jNKEyHYB2DHh5vXSI4USLFo29vzUYl" });
    expect(parseDeeplink("offy://track?id=RGdkabupfPI")).toEqual({
      type: "track",
      id: "RGdkabupfPI",
    });
    expect(parseDeeplink("offy://track?id=sc:123456789")).toEqual({
      type: "track",
      id: "sc:123456789",
    });
    expect(parseDeeplink("offy://playlist?id=sc_pl_998877")).toEqual({
      type: "playlist",
      id: "sc_pl_998877",
    });
  });

  it("accepts artist names used when a track has no channel id", () => {
    expect(parseDeeplink("offy://artist?id=LATIN%20MAFIA")).toEqual({
      type: "artist",
      id: "LATIN MAFIA",
    });
  });

  it("rejects smuggled urls", () => {
    expect(parseDeeplink("https://evil.com")).toBeNull();
    expect(parseDeeplink("javascript:alert(1)")).toBeNull();
    expect(parseDeeplink("offy://artist?id=LATIN%20MAFIA%0A")).toBeNull();
    expect(
      parseDeeplink("offy://artist?id=UCaaaaaaaaaaaaaaaaaaaaaa&x=1&y=2"),
    ).toEqual({
      type: "artist",
      id: "UCaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(
      parseDeeplink(
        "offy://artist?id=UCaaaaaaaaaaaaaaaaaaaaaa&id=UCbbbbbbbbbbbbbbbbbbbbbb",
      ),
    ).toBeNull();
    expect(parseDeeplink("offy://artist")).toBeNull();
    expect(parseDeeplink("offy://evil?id=RGdkabupfPI")).toBeNull();
    expect(parseDeeplink("offy://track?id=RGdkabupfPIextra")).toBeNull();
    expect(
      parseDeeplink("offy://artist?id=ABaaaaaaaaaaaaaaaaaaaaaa"),
    ).toBeNull();
    expect(parseDeeplink("offy://artist?id=UCaaa/../../../../etc")).toBeNull();
    expect(parseDeeplink("not a url")).toBeNull();
  });

  it("accepts profile usernames and IDs without permitting arbitrary paths", () => {
    expect(parseDeeplink("offy://profile?id=music_fan")).toEqual({
      type: "profile",
      id: "music_fan",
    });
    const id = "12345678-1234-1234-1234-123456789abc";
    expect(parseDeeplink(`offy://profile/${id}`)).toEqual({ type: "profile", id });
    expect(parseDeeplink("offy://profile?id=music%2Ffan")).toBeNull();
    expect(parseDeeplink("offy://profile?id=music_fan%0A")).toBeNull();
  });

  it("finds the deeplink arg anywhere in argv", () => {
    expect(
      findDeeplinkArg(["/usr/bin/offy", "offy://track?id=RGdkabupfPI"]),
    ).toBe("offy://track?id=RGdkabupfPI");
    expect(findDeeplinkArg(["/usr/bin/offy", "--no-sandbox"])).toBeUndefined();
  });
});
