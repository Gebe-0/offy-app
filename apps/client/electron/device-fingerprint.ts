import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PLACEHOLDER_VALUES = new Set([
  "TO BE FILLED BY O.E.M.",
  "DEFAULT STRING",
  "SYSTEM SERIAL NUMBER",
  "BASE BOARD SERIAL NUMBER",
  "CHASSIS SERIAL NUMBER",
  "NOT SPECIFIED",
  "NOT APPLICABLE",
  "NONE",
  "N/A",
  "NA",
  "OEM",
  "INVALID",
  "UNKNOWN",
  "EMPTY",
  "STANDARD",
  "SYSTEM PRODUCT NAME",
  "0123456789",
  "123456789",
  "1234567890",
  "MB-1234567890",
  "SYS-1234567890",
]);

function sanitizeMachineSignal(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw
    .trim()
    .replace(/^\{|\}$/g, "")
    .trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();
  if (PLACEHOLDER_VALUES.has(upper)) return null;

  const compact = upper.replace(/[-\s_]/g, "");
  if (compact.length < 6) return null;
  if (/^0+$/.test(compact)) return null;
  if (/^F+$/.test(compact)) return null;
  if (/^(.)\1{5,}$/.test(compact)) return null;
  if (upper === "03000200-0400-0500-0006-000700080009") return null;

  return trimmed.toLowerCase();
}

async function queryWindowsRegistry(
  keyPath: string,
  valueName: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "reg.exe",
      ["query", keyPath, "/v", valueName, "/reg:64"],
      { timeout: 1500, windowsHide: true },
    );
    const match = stdout.match(
      new RegExp(`${valueName}\\s+REG_\\w+\\s+(.+)`, "i"),
    );
    return sanitizeMachineSignal(match?.[1]);
  } catch {
    return null;
  }
}

async function readWindowsMachineId(): Promise<string | null> {
  const candidates: Array<[string, string]> = [
    ["HKLM\\SOFTWARE\\Microsoft\\Cryptography", "MachineGuid"],
    ["HKLM\\SOFTWARE\\Microsoft\\SQMClient", "MachineId"],
    [
      "HKLM\\SYSTEM\\CurrentControlSet\\Control\\IDConfigDB\\Hardware Profiles\\0001",
      "HwProfileGuid",
    ],
  ];
  for (const [key, value] of candidates) {
    const found = await queryWindowsRegistry(key, value);
    if (found) return found;
  }
  return null;
}

async function readLinuxMachineId(): Promise<string | null> {
  for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const content = await fs.readFile(p, "utf8");
      const clean = sanitizeMachineSignal(content);
      if (clean) return clean;
    } catch {
      // try next path
    }
  }
  return null;
}

async function readDarwinMachineId(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "ioreg",
      ["-rd1", "-c", "IOPlatformExpertDevice"],
      { timeout: 1500 },
    );
    const match = stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
    return sanitizeMachineSignal(match?.[1]);
  } catch {
    return null;
  }
}

async function resolveDeviceFingerprint(): Promise<string | null> {
  let rawId: string | null = null;
  if (process.platform === "win32") {
    rawId = await readWindowsMachineId();
  } else if (process.platform === "linux") {
    rawId = await readLinuxMachineId();
  } else if (process.platform === "darwin") {
    rawId = await readDarwinMachineId();
  }
  if (!rawId) return null;
  return crypto
    .createHash("sha256")
    .update(`offy-hwid-v1:${process.platform}:${rawId}`)
    .digest("hex");
}

let cachedPromise: Promise<string | null> | null = null;

export function getDeviceFingerprint(): Promise<string | null> {
  if (!cachedPromise) {
    const attempt = resolveDeviceFingerprint()
      .catch(() => null)
      .then((value) => {
        if (!value && cachedPromise === attempt) {
          cachedPromise = null;
        }
        return value;
      });
    cachedPromise = attempt;
  }
  return cachedPromise;
}

export function warmupDeviceFingerprint(): void {
  void getDeviceFingerprint();
}
