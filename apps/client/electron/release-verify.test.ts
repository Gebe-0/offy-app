import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseSha256Sums, verifyEd25519Signature } from "./release-verify";

describe("release-verify", () => {
  it("verifies valid Ed25519 signatures and rejects tampered payloads", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pubHex = publicKey
      .export({ type: "spki", format: "der" })
      .toString("hex");
    const payload = Buffer.from(
      "a".repeat(64) + "  OFFY-Setup-3.2.1.exe\n",
      "utf8",
    );
    const sig = crypto.sign(null, payload, privateKey).toString("base64");

    expect(verifyEd25519Signature(payload, sig, pubHex)).toBe(true);
    expect(verifyEd25519Signature(Buffer.from("tampered"), sig, pubHex)).toBe(
      false,
    );
  });

  it("parses SHA256SUMS.txt lines", () => {
    const hash = "0123456789abcdef".repeat(4);
    const parsed = parseSha256Sums(`${hash}  OFFY-Setup-3.2.1.exe\n`);
    expect(parsed.get("OFFY-Setup-3.2.1.exe")).toBe(hash);
  });
});
