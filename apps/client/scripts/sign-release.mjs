// Signs release/SHA256SUMS.txt with Ed25519 and verifies the signature against
// RELEASE_SIGNING_PUBLIC_KEY_DER_HEX before succeeding.
//
// Expected secret format for OFFY_RELEASE_PRIVATE_KEY:
//   Base64-encoded PKCS#8 PEM private key (or raw PKCS#8 PEM text).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const rootDir = path.resolve(import.meta.dirname, "..");
const sumsPath = path.join(rootDir, "release", "SHA256SUMS.txt");
const sigPath = path.join(rootDir, "release", "SHA256SUMS.txt.sig");
const verifySourcePath = path.join(rootDir, "electron", "release-verify.ts");

const keyRaw = (process.env.OFFY_RELEASE_PRIVATE_KEY || "").trim();
if (!keyRaw) {
  console.error("Missing OFFY_RELEASE_PRIVATE_KEY secret");
  process.exit(1);
}

const keyPem = keyRaw.includes("BEGIN PRIVATE KEY")
  ? Buffer.from(keyRaw, "utf8")
  : Buffer.from(keyRaw, "base64");

let privateKey;
try {
  privateKey = crypto.createPrivateKey(keyPem);
} catch (err) {
  console.error(
    "Invalid OFFY_RELEASE_PRIVATE_KEY (expected base64-encoded PKCS#8 PEM or raw PEM):",
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
}

if (!fs.existsSync(sumsPath)) {
  console.error(`Missing checksums file: ${sumsPath}`);
  process.exit(1);
}

const payload = fs.readFileSync(sumsPath);
if (payload.length === 0) {
  console.error("Refusing to sign empty release/SHA256SUMS.txt");
  process.exit(1);
}

const sig = crypto.sign(null, payload, privateKey).toString("base64");

// Self-verify against the embedded public key in electron/release-verify.ts
const verifySrc = fs.readFileSync(verifySourcePath, "utf8");
const pubMatch = verifySrc.match(
  /RELEASE_SIGNING_PUBLIC_KEY_DER_HEX\s*=\s*"([0-9a-f]+)"/i,
);
if (!pubMatch) {
  console.error(
    "Could not locate RELEASE_SIGNING_PUBLIC_KEY_DER_HEX in release-verify.ts",
  );
  process.exit(1);
}
const publicKey = crypto.createPublicKey({
  key: Buffer.from(pubMatch[1], "hex"),
  format: "der",
  type: "spki",
});
const verified = crypto.verify(
  null,
  payload,
  publicKey,
  Buffer.from(sig, "base64"),
);
if (!verified) {
  console.error(
    "Signature self-verification failed: OFFY_RELEASE_PRIVATE_KEY does not match RELEASE_SIGNING_PUBLIC_KEY_DER_HEX",
  );
  process.exit(1);
}

fs.writeFileSync(sigPath, `${sig}\n`, "ascii");
console.log("Signed and verified release/SHA256SUMS.txt.sig");
