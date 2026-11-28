import { beforeEach, describe, expect, it } from "vitest";
import { migrateLegacyStorageSync } from "./legacyMigration";

describe("migrateLegacyStorageSync", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("migrates liner_ and liner: keys to offy_ and offy: without overwriting existing offy keys", () => {
    localStorage.setItem("liner_locale", "pt");
    localStorage.setItem("liner_visual_mode", "dark");
    localStorage.setItem("offy_visual_mode", "light");
    localStorage.setItem("liner:artist:123", '{"ok":true}');

    migrateLegacyStorageSync();

    expect(localStorage.getItem("offy_locale")).toBe("pt");
    expect(localStorage.getItem("offy_visual_mode")).toBe("light");
    expect(localStorage.getItem("offy:artist:123")).toBe('{"ok":true}');
    expect(localStorage.getItem("liner_locale")).toBeNull();
    expect(localStorage.getItem("liner_visual_mode")).toBeNull();
    expect(localStorage.getItem("liner:artist:123")).toBeNull();
    expect(localStorage.getItem("offy_storage_migrated_v1")).toBe("1");
  });
});
