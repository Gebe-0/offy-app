import net from "node:net";
import { ApiError } from "./http.js";

interface Bucket {
  count: number;
  resetAt: number;
}

const MAX_KEYS = 50_000;
const buckets = new Map<string, Bucket>();

function normalizeKey(rawKey: string): string {
  // Find the longest valid IP suffix after any ':' separator so compound keys
  // like "login:ip:2001:db8::1" or "login:ip:::ffff:1.2.3.4" normalize properly.
  let candidate: string | null = null;
  let prefix = "";
  let pos = rawKey.indexOf(":");
  while (pos !== -1) {
    const suffix = rawKey.slice(pos + 1).trim();
    if (suffix && net.isIP(suffix)) {
      candidate = suffix;
      prefix = rawKey.slice(0, pos + 1);
      break;
    }
    pos = rawKey.indexOf(":", pos + 1);
  }
  if (!candidate) return rawKey;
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
  return `${prefix}${lower}`;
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
