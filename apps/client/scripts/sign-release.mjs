import fs from "node:fs";
import crypto from "node:crypto";

const keyB64 = (process.env.OFFY_RELEASE_PRIVATE_KEY || "").trim();
if (!keyB64) {
  console.error("Missing OFFY_RELEASE_PRIVATE_KEY secret");
  process.exit(1);
}

const privateKey = crypto.createPrivateKey(Buffer.from(keyB64, "base64"));
const payload = fs.readFileSync("release/SHA256SUMS.txt");
const sig = crypto.sign(null, payload, privateKey).toString("base64");
fs.writeFileSync("release/SHA256SUMS.txt.sig", `${sig}\n`, "ascii");
console.log("Signed release/SHA256SUMS.txt.sig");
