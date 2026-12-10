import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const RELEASE_SIGNING_PUBLIC_KEY_DER_HEX =
  "302a300506032b6570032100daade2fcc177d92c35e17c8b83dd02e76032b3b7b4e9a120d8dc0a002d0b2ca2";

export function verifyEd25519Signature(
  payload: Buffer,
  signatureBase64: string,
  publicKeyDerHex = RELEASE_SIGNING_PUBLIC_KEY_DER_HEX,
): boolean {
  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(publicKeyDerHex, "hex"),
      format: "der",
      type: "spki",
    });
    const sigBuf = Buffer.from(signatureBase64.trim(), "base64");
    return crypto.verify(null, payload, publicKey, sigBuf);
  } catch {
    return false;
  }
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
  });
}

export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (match) {
      map.set(path.basename(match[2].trim()), match[1].toLowerCase());
    }
  }
  return map;
}

export async function verifyReleaseInstaller(
  version: string,
  downloadedFilePath: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const tag = version.startsWith("v") ? version : `v${version}`;
  const baseUrl = "https://api.cloudfy.shop/releases";

  // Prefer version-scoped checksums to avoid races with newer releases; fall back to flat path if 404.
  let [sumsRes, sigRes] = await Promise.all([
    fetch(`${baseUrl}/${encodeURIComponent(tag)}/SHA256SUMS.txt`, {
      signal: AbortSignal.timeout(15_000),
    }),
    fetch(`${baseUrl}/${encodeURIComponent(tag)}/SHA256SUMS.txt.sig`, {
      signal: AbortSignal.timeout(15_000),
    }),
  ]);
  if (sumsRes.status === 404 || sigRes.status === 404) {
    [sumsRes, sigRes] = await Promise.all([
      fetch(`${baseUrl}/SHA256SUMS.txt`, {
        signal: AbortSignal.timeout(15_000),
      }),
      fetch(`${baseUrl}/SHA256SUMS.txt.sig`, {
        signal: AbortSignal.timeout(15_000),
      }),
    ]);
  }

  if (!sumsRes.ok || !sigRes.ok) {
    return {
      ok: false,
      error: `Assinatura da release ${tag} ausente (HTTP ${sumsRes.status}/${sigRes.status}).`,
    };
  }

  const sumsBuf = Buffer.from(await sumsRes.arrayBuffer());
  const sigBase64 = (await sigRes.text()).trim();

  if (!verifyEd25519Signature(sumsBuf, sigBase64)) {
    return {
      ok: false,
      error: `Assinatura Ed25519 inválida para a release ${tag}.`,
    };
  }

  const sums = parseSha256Sums(sumsBuf.toString("utf8"));
  const fileName = path.basename(downloadedFilePath).replace(/^temp-/i, "");
  const cleanVersion = version.replace(/^v/, "");
  const expected =
    sums.get(fileName) ?? sums.get(`OFFY-Setup-${cleanVersion}.exe`);

  if (!expected) {
    return {
      ok: false,
      error: `Hash do instalador (${fileName}) não encontrado em SHA256SUMS.txt.`,
    };
  }

  const actual = await sha256File(downloadedFilePath);
  if (actual !== expected) {
    return {
      ok: false,
      error:
        "Hash SHA-256 do instalador baixado não confere com a assinatura Ed25519.",
    };
  }

  return { ok: true };
}
