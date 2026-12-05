import net from "node:net";
import { ApiError } from "./http.js";

interface Bucket {
  count: number;
  resetAt: number;
}

const MAX_KEYS = 50_000;
const buckets = new Map<string, Bucket>();

function normalizeKey(rawKey: string): string {
  // Normalize IPv4-mapped IPv6 and bucket IPv6 addresses to /64 to prevent rotation bypass
  const idx = rawKey.lastIndexOf(":");
  if (idx === -1) return rawKey;
  const maybeIp = rawKey.slice(idx + 1).trim();
  // Also handle keys ending in an IPv6 address (which contains multiple colons)
  const firstColon = rawKey.indexOf(":");
  const suffix = rawKey.slice(firstColon + 1).trim();
  const candidate = net.isIP(suffix) ? suffix : net.isIP(maybeIp) ? maybeIp : null;
  if (!candidate) return rawKey;
  const prefix = rawKey.slice(0, rawKey.length - candidate.length);
  const lower = candidate.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.slice(7);
    if (net.isIPv4(v4)) return `${prefix}${v4}`;
  }
  if (net.isIPv6(lower)) {
    const [head = "", tail = ""] = lower.split("::");
    const headParts = head ? head.split(":") : [];
    const tailParts = tail ? tail.split(":") : [];
    const missing = Math.max(0, 8 - headParts.length - tailParts.length);
    const full = [...headParts, ...Array<string>(missing).fill("0"), ...tailParts].map((g) =>
      g.padStart(4, "0"),
    );
    if (full.length === 8) {
      return `${prefix}${full.slice(0, 4).join(":")}::/64`;
    }
  }
  return rawKey;
}

export function checkRateLimit(
  rawKey: string,
  maxAttempts: number,
  windowMs = 60_000,
  message = "Muitas tentativas. Aguarde um minuto.",
): void {
  const key = normalizeKey(rawKey);
  const now = Date.now();
  const entry = buckets.get(key);
  if (!entry || now > entry.resetAt) {
    if (buckets.size >= MAX_KEYS) {
      // Evict expired entries first, then oldest entry if still full
      for (const [k, v] of buckets.entries()) {
        if (now > v.resetAt) buckets.delete(k);
        if (buckets.size < MAX_KEYS * 0.8) break;
      }
      if (buckets.size >= MAX_KEYS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
    }
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return;
  }
  if (entry.count >= maxAttempts) {
    throw new ApiError(429, message, "TOO_MANY_REQUESTS");
  }
  entry.count += 1;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, entry] of buckets.entries()) {
    if (now > entry.resetAt) buckets.delete(k);
  }
}, 5 * 60_000).unref();
