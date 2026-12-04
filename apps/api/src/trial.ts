import crypto from "node:crypto";
import net from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import { sql, type Sql } from "./db.js";
import { env } from "./env.js";

export const TRIAL_DURATION_HOURS = 24;
const MAX_TRIALS_PER_IP_24H = 3;
const MAX_TRIALS_PER_PREFIX_24H = 8;
const HWID_RE = /^[a-f0-9]{64}$/;

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "10minutemail.com",
  "10minutemail.net",
  "1secmail.com",
  "1secmail.net",
  "1secmail.org",
  "anonaddy.me",
  "bccto.me",
  "burnermail.io",
  "chacuo.net",
  "crazymailing.com",
  "discard.email",
  "dispostable.com",
  "dropmail.me",
  "duck.com",
  "e4ward.com",
  "emailfake.com",
  "emailondeck.com",
  "eyepaste.com",
  "fakeinbox.com",
  "filzmail.com",
  "flyspam.com",
  "generator.email",
  "getairmail.com",
  "getnada.com",
  "gishpuppy.com",
  "grr.la",
  "guerrillamail.biz",
  "guerrillamail.com",
  "guerrillamail.de",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamailblock.com",
  "haltospam.com",
  "harakirimail.com",
  "inboxbear.com",
  "instant-mail.de",
  "jetable.org",
  "kasmail.com",
  "kurzepost.de",
  "letthemeatspam.com",
  "litedrop.com",
  "mailcatch.com",
  "maildrop.cc",
  "mailinator.com",
  "mailnesia.com",
  "mailsac.com",
  "meltmail.com",
  "mintemail.com",
  "mohmal.com",
  "mozmail.com",
  "mt2014.com",
  "mt2015.com",
  "mytemp.email",
  "mytrashmail.com",
  "neomailbox.com",
  "no-spam.ws",
  "nobulk.com",
  "noclickemail.com",
  "nogmailspam.info",
  "nomail.xl.cx",
  "nomail2me.com",
  "nospam.ze.tc",
  "nospam4.us",
  "nospamfor.us",
  "nospamthanks.info",
  "nowmymail.com",
  "objectmail.com",
  "obobbo.com",
  "oneoffemail.com",
  "onewaymail.com",
  "ordinaryamerican.net",
  "otherinbox.com",
  "owlpic.com",
  "pjjkp.com",
  "plexolan.de",
  "pokemail.net",
  "privaterelay.appleid.com",
  "proxymail.eu",
  "quickinbox.com",
  "rcpt.at",
  "recode.me",
  "recursor.net",
  "regbypass.com",
  "rhyta.com",
  "rklips.com",
  "rmqkr.net",
  "rppkn.com",
  "rtrtr.com",
  "s0ny.net",
  "safe-mail.net",
  "safetymail.info",
  "safetypost.de",
  "sandelf.de",
  "saynotospams.com",
  "selfdestructingmail.com",
  "sendspamhere.com",
  "sharklasers.com",
  "shiftmail.com",
  "shitmail.me",
  "shortmail.net",
  "sibmail.com",
  "simplelogin.co",
  "skeefmail.com",
  "slaskpost.se",
  "slopsbox.com",
  "smellfear.com",
  "snakemail.com",
  "sneakemail.com",
  "snkmail.com",
  "sofimail.com",
  "sofort-mail.de",
  "sogetthis.com",
  "soodonims.com",
  "spam.la",
  "spam4.me",
  "spamavert.com",
  "spambob.net",
  "spambog.com",
  "spambog.de",
  "spambog.ru",
  "spambox.us",
  "spamcannon.com",
  "spamcannon.net",
  "spamcero.com",
  "spamcorptastic.com",
  "spamcowboy.com",
  "spamcowboy.net",
  "spamcowboy.org",
  "spamday.com",
  "spamex.com",
  "spamfree24.com",
  "spamfree24.de",
  "spamfree24.eu",
  "spamfree24.info",
  "spamfree24.net",
  "spamfree24.org",
  "spamgourmet.com",
  "spamherelots.com",
  "spamhereplease.com",
  "spamhole.com",
  "spamify.com",
  "spaminator.de",
  "spamkill.info",
  "spaml.com",
  "spaml.de",
  "spammotel.com",
  "spamobox.com",
  "spamspot.com",
  "spamthis.co.uk",
  "spamtrail.com",
  "speed.1s.fr",
  "supergreatmail.com",
  "supermailer.jp",
  "suremail.info",
  "teewars.org",
  "teleworm.com",
  "teleworm.us",
  "temp-mail.io",
  "temp-mail.org",
  "tempalias.com",
  "tempe-mail.com",
  "tempemail.biz",
  "tempemail.com",
  "tempemail.net",
  "tempinbox.co.uk",
  "tempinbox.com",
  "tempmail.com",
  "tempmail.eu",
  "tempmail.net",
  "tempmail.plus",
  "tempmail2.com",
  "tempmaildemo.com",
  "tempmailer.com",
  "tempmailo.com",
  "tempomail.fr",
  "temporarily.de",
  "temporarioemail.com.br",
  "temporaryemail.net",
  "temporaryforwarding.com",
  "temporaryinbox.com",
  "tempr.email",
  "thanksnospam.info",
  "thankyou2010.com",
  "thisisnotmyrealemail.com",
  "throam.com",
  "throwawayemailaddress.com",
  "throwawaymail.com",
  "tilien.com",
  "tmailinator.com",
  "tmpmail.net",
  "tmpmail.org",
  "tradermail.info",
  "trash-amil.com",
  "trash-mail.at",
  "trash-mail.com",
  "trash-mail.de",
  "trash2009.com",
  "trashdevil.com",
  "trashdevil.de",
  "trashemail.de",
  "trashmail.at",
  "trashmail.com",
  "trashmail.de",
  "trashmail.me",
  "trashmail.net",
  "trashmail.org",
  "trashmailer.com",
  "trashymail.com",
  "trashymail.net",
  "trillianpro.com",
  "turual.com",
  "twinmail.de",
  "tyldd.com",
  "uggsrock.com",
  "upliftnow.com",
  "uplipht.com",
  "venompen.com",
  "veryrealemail.com",
  "viditag.com",
  "viewcastmedia.com",
  "viewcastmedia.net",
  "viewcastmedia.org",
  "webm4il.info",
  "wegwerfadresse.de",
  "wegwerfemail.de",
  "wegwerfmail.de",
  "wegwerfmail.net",
  "wegwerfmail.org",
  "wetrainbayarea.com",
  "wetrainbayarea.org",
  "wh4f.org",
  "whyspam.me",
  "willselfdestruct.com",
  "winemaven.info",
  "wronghead.com",
  "wuzup.net",
  "wuzupmail.net",
  "wwwnew.eu",
  "xagloo.com",
  "xemaps.com",
  "xents.com",
  "xmaily.com",
  "xoxy.net",
  "yep.it",
  "yogamaven.com",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
  "yuurok.com",
  "zehnminutenmail.de",
  "zippymail.info",
  "zoaxe.com",
  "zoemail.org",
]);

function hmacHash(namespace: string, value: string): string {
  return crypto
    .createHmac("sha256", env.hwidPepper)
    .update(`${namespace}:${value}`)
    .digest("hex");
}

export function extractDeviceFingerprint(headers: IncomingHttpHeaders): string | null {
  const raw = headers["x-device-fingerprint"];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase() ?? "";
  return HWID_RE.test(value) ? value : null;
}

export function canonicalizeEmail(email: string): {
  canonical: string;
  domain: string;
  isDisposable: boolean;
} | null {
  const cleaned = email.trim().toLowerCase();
  if (!cleaned || cleaned.length > 254) return null;
  const at = cleaned.lastIndexOf("@");
  if (at <= 0 || at === cleaned.length - 1) return null;
  let local = cleaned.slice(0, at);
  let domain = cleaned.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";

  // Strip +alias for trial deduplication
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);

  // Gmail ignores dots in the local part
  if (domain === "gmail.com") {
    local = local.replace(/\./g, "");
  }

  if (!local) return null;
  return {
    canonical: `${local}@${domain}`,
    domain,
    isDisposable: DISPOSABLE_EMAIL_DOMAINS.has(domain),
  };
}

function normalizeIpAndPrefix(rawIp?: string | null): { ip: string; prefix: string } | null {
  if (!rawIp) return null;
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith("::ffff:")) {
    const v4 = ip.slice(7);
    if (net.isIPv4(v4)) ip = v4;
  }
  if (net.isIPv4(ip)) {
    const parts = ip.split(".");
    return { ip, prefix: `${parts[0]}.${parts[1]}.${parts[2]}.0/24` };
  }
  if (net.isIPv6(ip)) {
    // Expand :: to compute canonical /64 prefix
    const [head = "", tail = ""] = ip.split("::");
    const headParts = head ? head.split(":") : [];
    const tailParts = tail ? tail.split(":") : [];
    const missing = Math.max(0, 8 - headParts.length - tailParts.length);
    const full = [
      ...headParts,
      ...Array<string>(missing).fill("0"),
      ...tailParts,
    ].map((g) => g.padStart(4, "0"));
    if (full.length === 8) {
      return { ip: full.join(":"), prefix: `${full.slice(0, 4).join(":")}::/64` };
    }
    return { ip, prefix: ip };
  }
  return null;
}

export interface ClaimTrialOptions {
  userId: string;
  deviceFingerprint: string | null;
  ip?: string | null;
  oauthSubject?: { provider: string; providerUserId: string } | null;
}

export interface ClaimTrialResult {
  granted: boolean;
  expiresAt: string | null;
}

async function runClaim(tx: Sql, opts: ClaimTrialOptions): Promise<ClaimTrialResult> {
  if (!opts.deviceFingerprint || !HWID_RE.test(opts.deviceFingerprint)) {
    return { granted: false, expiresAt: null };
  }

  const [user] = await tx<
    Array<{
      id: string;
      email: string;
      role: string;
      subscription_lifetime: boolean;
      subscription_expires_at: string | null;
    }>
  >`
    select id, email, role, subscription_lifetime, subscription_expires_at
    from users
    where id = ${opts.userId}
    for update
  `;

  if (!user) return { granted: false, expiresAt: null };
  if (
    user.role === "admin" ||
    user.subscription_lifetime ||
    user.subscription_expires_at !== null
  ) {
    return { granted: false, expiresAt: user.subscription_expires_at };
  }

  const emailInfo = canonicalizeEmail(user.email);
  if (!emailInfo || emailInfo.isDisposable) {
    return { granted: false, expiresAt: null };
  }

  // Never grant trial to accounts that already paid or redeemed a key
  const [priorBilling] = await tx<Array<{ has_prior: boolean }>>`
    select (
      exists (select 1 from subscription_payments where user_id = ${user.id})
      or exists (select 1 from subscription_keys where redeemed_by = ${user.id})
      or exists (select 1 from trial_claims where user_id = ${user.id})
    ) as has_prior
  `;
  if (priorBilling?.has_prior) {
    return { granted: false, expiresAt: null };
  }

  // Resolve OAuth subject (either passed during OAuth signup or already linked)
  let oauthSubject = opts.oauthSubject ?? null;
  if (!oauthSubject) {
    const [conn] = await tx<Array<{ provider: string; provider_user_id: string }>>`
      select provider, provider_user_id
      from user_oauth_connections
      where user_id = ${user.id}
      order by created_at asc
      limit 1
    `;
    if (conn) {
      oauthSubject = { provider: conn.provider, providerUserId: conn.provider_user_id };
    }
  }

  const hwidHash = hmacHash("device", opts.deviceFingerprint);
  const emailCanonicalHash = hmacHash("email", emailInfo.canonical);
  const oauthSubjectHash = oauthSubject
    ? hmacHash("oauth", `${oauthSubject.provider}:${oauthSubject.providerUserId}`)
    : null;

  const ipNorm = normalizeIpAndPrefix(opts.ip);
  const ipHash = ipNorm ? hmacHash("ip", ipNorm.ip) : null;
  const ipPrefixHash = ipNorm ? hmacHash("prefix", ipNorm.prefix) : null;

  // Sliding 24h IP/subnet quota (serialized via transaction-scoped advisory lock)
  if (ipHash && ipPrefixHash) {
    await tx`select pg_advisory_xact_lock(hashtext(${`trial_prefix:${ipPrefixHash}`}))`;
    const [counts] = await tx<Array<{ ip_cnt: string; prefix_cnt: string }>>`
      select
        count(*) filter (where ip_hash = ${ipHash} and created_at > now() - interval '24 hours')::text as ip_cnt,
        count(*) filter (where ip_prefix_hash = ${ipPrefixHash} and created_at > now() - interval '24 hours')::text as prefix_cnt
      from trial_claims
      where created_at > now() - interval '24 hours'
        and (ip_hash = ${ipHash} or ip_prefix_hash = ${ipPrefixHash})
    `;
    if (
      Number(counts?.ip_cnt ?? 0) >= MAX_TRIALS_PER_IP_24H ||
      Number(counts?.prefix_cnt ?? 0) >= MAX_TRIALS_PER_PREFIX_24H
    ) {
      return { granted: false, expiresAt: null };
    }
  }

  const [inserted] = await tx<Array<{ expires_at: string }>>`
    insert into trial_claims (
      user_id,
      hwid_hash,
      email_canonical_hash,
      oauth_subject_hash,
      ip_hash,
      ip_prefix_hash,
      expires_at
    )
    values (
      ${user.id},
      ${hwidHash},
      ${emailCanonicalHash},
      ${oauthSubjectHash},
      ${ipHash},
      ${ipPrefixHash},
      now() + make_interval(hours => ${TRIAL_DURATION_HOURS})
    )
    on conflict do nothing
    returning expires_at
  `;

  if (!inserted) {
    return { granted: false, expiresAt: null };
  }

  await tx`
    update users
    set subscription_expires_at = ${inserted.expires_at}
    where id = ${user.id}
      and subscription_expires_at is null
  `;

  return { granted: true, expiresAt: inserted.expires_at };
}

/**
 * Atomically claims a 24h trial if the user/device/email/OAuth/IP are eligible.
 * Pass `existingTx` when already inside `sql.begin(...)`; otherwise opens its own transaction.
 */
export async function claimTrialIfEligible(
  opts: ClaimTrialOptions,
  existingTx?: Sql,
): Promise<ClaimTrialResult> {
  if (existingTx) {
    return runClaim(existingTx, opts);
  }
  return sql.begin(async (tx) => runClaim(tx as unknown as Sql, opts));
}
