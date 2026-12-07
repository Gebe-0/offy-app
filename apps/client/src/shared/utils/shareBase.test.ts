import { describe, expect, it } from "vitest";
import { resolveShareBaseUrl } from "./share";

describe("resolveShareBaseUrl", () => {
  it("falls back to the prod share base when no explicit setting is given", () => {
    expect(resolveShareBaseUrl(undefined, "https://staging.tryliner.fun")).toBe(
      "https://api.cloudfy.shop",
    );
  });

  it("uses the prod link for the prod api and anything unknown", () => {
    expect(resolveShareBaseUrl(undefined, "https://api.tryliner.fun")).toBe(
      "https://api.cloudfy.shop",
    );
    expect(resolveShareBaseUrl("", "not a url")).toBe(
      "https://api.cloudfy.shop",
    );
  });

  it("lets an explicit setting win", () => {
    expect(
      resolveShareBaseUrl(
        "http://localhost:1193/",
        "https://staging.tryliner.fun",
      ),
    ).toBe("http://localhost:1193");
  });
});
