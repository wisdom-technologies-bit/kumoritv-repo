/**
 * Tier 1 stream hardening: the parts that are possible for an aggregator.
 *
 * KumoriTV does not package or encrypt the media. The bytes come from third-party
 * HLS hosts, so CENC/Widevine/FairPlay and A/B watermarking are not available at
 * any price: there is no asset of ours to encrypt. What IS available is making a
 * copied URL useless:
 *
 *   - a short-lived token, so a URL pasted into VLC dies within minutes,
 *   - binding to a session, an IP subnet and a user agent, so a URL pasted into
 *     another machine or another player does not work at all,
 *   - a per-session concurrency cap and a quota, so a script pulling faster than
 *     real time gets cut off,
 *   - optional Turnstile on the endpoint that mints streams.
 *
 * Staged rollout (see docs/proxy-tier1.md):
 *   PROXY_TIER1_MODE=off      nothing is checked. Default.
 *   PROXY_TIER1_MODE=shadow   every check runs and mismatches are logged, nothing
 *                             is blocked. Run this first and watch the logs.
 *   PROXY_TIER1_MODE=enforce  mismatches are refused with 403.
 *
 * Everything here is edge-safe: WebCrypto only, no node builtins, no I/O except
 * the Turnstile verify call.
 */

import type { ProxyPayload } from "./signing";

export type Tier1Mode = "off" | "shadow" | "enforce";

const COOKIE = "kumori_stream_sid";
/** 12 hours: long enough for a binge, short enough that it is not permanent. */
const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60;

function numberFromEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

export function tier1Mode(): Tier1Mode {
  const value = (process.env.PROXY_TIER1_MODE || "off").trim().toLowerCase();
  if (value === "enforce" || value === "on" || value === "1") return "enforce";
  if (value === "shadow" || value === "log") return "shadow";

  return "off";
}

/**
 * How long each kind of URL lives.
 *
 * The manifest token is only used when the player loads the playlist, so 120s is
 * generous for that. The segment tokens are minted INSIDE the playlist and are
 * the ones a 45 minute episode spends, so they get an hour; cutting them to
 * minutes would break playback at the two minute mark with no way for hls.js to
 * refresh a VOD playlist it has already parsed.
 */
export function tokenTtlSeconds(kind: "manifest" | "segment" | "asset"): number {
  if (kind === "manifest") return numberFromEnv("PROXY_MANIFEST_TTL_SECONDS", 120);
  if (kind === "segment") return numberFromEnv("PROXY_SEGMENT_TTL_SECONDS", 3600);

  return numberFromEnv("PROXY_ASSET_TTL_SECONDS", 3600);
}

export function sessionCookieName(): string {
  return COOKIE;
}

export function sessionCookie(sessionId: string): string {
  return [
    `${COOKIE}=${sessionId}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
  ].join("; ");
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;

  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;

    const value = part.slice(index + 1).trim();
    if (value) return value;
  }

  return null;
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** 16 random bytes, hex. The session id is opaque: it is not derived from the IP. */
export function mintSession(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function readSession(req: Request): string | null {
  const value = readCookie(req, COOKIE);
  return value && /^[0-9a-f]{16,64}$/i.test(value) ? value.toLowerCase() : null;
}

/** An address we are willing to key a limit on, or "" for anything else. */
function cleanIp(value: string | null | undefined): string {
  const raw = (value || "").trim();
  if (!raw) return "";

  // Ports and brackets are not part of the identity.
  const bare = raw.replace(/^\[/, "").replace(/\]$/, "").split("%")[0];

  // IPv4, optionally IPv4-mapped IPv6.
  const mapped = bare.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  const v4 = mapped ? mapped[1] : bare;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4)) {
    const octets = v4.split(".").map(Number);
    return octets.every((octet) => octet <= 255) ? octets.join(".") : "";
  }

  // IPv6, loosely: hex groups and colons only. ipSubnet() does the real work.
  if (bare.includes(":") && /^[0-9a-f:]+$/i.test(bare)) return bare.toLowerCase();

  return "";
}

/**
 * The visitor's address, as far as a header can be believed.
 *
 * This used to read the FIRST `x-forwarded-for` entry, which is the one the
 * caller writes. Rotating that header handed every request a fresh rate-limit
 * bucket and a fresh subnet, so both the resolve limiter and the subnet binding
 * were optional for anyone who read the source. `cf-connecting-ip` and
 * `x-real-ip` are written by the proxies we sit behind and overwrite whatever
 * the client sends. A forwarded list is read from the END for the same reason:
 * each hop appends, so only the last entry came from a proxy rather than from
 * the caller.
 */
export function clientIp(req: Request): string {
  const cloudflare = cleanIp(req.headers.get("cf-connecting-ip"));
  if (cloudflare) return cloudflare;

  const real = cleanIp(req.headers.get("x-real-ip"));
  if (real) return real;

  const chain = (req.headers.get("x-forwarded-for") || "").split(",");
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const candidate = cleanIp(chain[index]);
    if (candidate) return candidate;
  }

  return "";
}

/**
 * A /24 for IPv4 and a /48 for IPv6.
 *
 * Mobile networks renumber inside a session and home connections do not, so a
 * /24 keeps a phone on the same cell tower working while still stopping the URL
 * from being used from a different network. The whole address would break real
 * viewers; a /16 would be too generous to be worth checking.
 */
export function ipSubnet(ip: string): string {
  const value = (ip || "").trim().toLowerCase();
  if (!value) return "";

  // IPv4-mapped IPv6 (::ffff:203.0.113.7) is an IPv4 client.
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const v4 = mapped ? mapped[1] : value;

  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) {
    const octets = v4.split(".");
    return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
  }

  if (value.includes(":")) {
    const groups = value.split("::")[0].split(":").filter(Boolean);
    const head = [groups[0] || "0", groups[1] || "0", groups[2] || "0"];
    return `${head.join(":")}::/48`;
  }

  return "";
}

const uaCache = new Map<string, string>();

/**
 * A fingerprint, not the header itself: the UA never needs to be stored, only
 * compared. Cached per isolate because the same UA arrives for every segment.
 */
export async function uaFingerprint(req: Request): Promise<string> {
  const ua = (req.headers.get("user-agent") || "").trim();
  if (!ua) return "";

  const cached = uaCache.get(ua);
  if (cached) return cached;

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ua));
  const value = hex(digest).slice(0, 16);
  if (uaCache.size > 500) uaCache.clear();
  uaCache.set(ua, value);

  return value;
}

/** The binding a freshly minted token should carry. */
export async function currentBinding(
  req: Request,
  sessionId?: string | null,
): Promise<{ s?: string; n?: string; a?: string }> {
  const session = sessionId ?? readSession(req);
  const subnet = ipSubnet(clientIp(req));
  const agent = await uaFingerprint(req);

  return {
    ...(session ? { s: session } : {}),
    ...(subnet ? { n: subnet } : {}),
    ...(agent ? { a: agent } : {}),
  };
}

export type BindingVerdict = {
  ok: boolean;
  /** Which check failed, for the log line and the 403 body. */
  reason?: "session" | "subnet" | "agent";
  /** True for a token minted before binding existed. */
  legacy?: boolean;
};

/**
 * Does this token belong to this request?
 *
 * A missing cookie is not a mismatch on its own: some browsers block cookies, and
 * the subnet and agent checks still apply. A PRESENT but different session is a
 * mismatch, because that is a copied URL.
 */
export async function checkBinding(payload: ProxyPayload, req: Request): Promise<BindingVerdict> {
  const boundSession = payload.s;
  const boundSubnet = payload.n;
  const boundAgent = payload.a;

  if (!boundSession && !boundSubnet && !boundAgent) return { ok: true, legacy: true };

  const presentSession = readSession(req);
  if (boundSession && presentSession && presentSession !== boundSession) {
    return { ok: false, reason: "session" };
  }

  if (boundSubnet) {
    const presentSubnet = ipSubnet(clientIp(req));
    // An unknown address cannot be compared; the agent check still runs.
    if (presentSubnet && presentSubnet !== boundSubnet) return { ok: false, reason: "subnet" };
  }

  if (boundAgent) {
    const presentAgent = await uaFingerprint(req);
    if (presentAgent && presentAgent !== boundAgent) return { ok: false, reason: "agent" };
  }

  return { ok: true };
}

/** One log line per reason per minute, so a bad deploy cannot flood the logs. */
const lastLog = new Map<string, number>();

function logOnce(reason: string, detail: string) {
  const now = Date.now();
  const previous = lastLog.get(reason) ?? 0;
  if (now - previous < 60_000) return;
  lastLog.set(reason, now);
  console.warn(`[proxy-tier1] ${reason} ${detail}`);
}

/**
 * The mode-aware gate every proxy route calls.
 *
 * Returns a Response when the request must be refused, or null to continue. In
 * shadow mode it returns null even on a mismatch, which is the whole point: run
 * it on production, read the logs, and only then switch to enforce.
 */
export async function guardProxyRequest(req: Request, payload: ProxyPayload): Promise<Response | null> {
  const mode = tier1Mode();
  if (mode === "off") return null;

  const verdict = await checkBinding(payload, req);

  if (verdict.legacy) {
    logOnce("legacy_token", "token without binding, allowed until it expires");
    return null;
  }

  if (verdict.ok) return null;

  logOnce(
    `binding_${verdict.reason}`,
    `mode=${mode} subnet=${ipSubnet(clientIp(req)) || "unknown"}`,
  );

  if (mode === "shadow") return null;

  return new Response(`binding_mismatch:${verdict.reason}`, {
    status: 403,
    headers: { "cache-control": "no-store" },
  });
}

/**
 * Per-session limits, held per isolate.
 *
 * Deliberately in-process: a shared counter would add a network hop to every
 * segment, which is exactly the latency this site cannot afford. A script spread
 * across many instances gets many allowances, but a single client hammering one
 * connection is stopped, and that is the case that shows up in the logs.
 */
const windows = new Map<string, { count: number; expiresAt: number }>();
const active = new Map<string, number>();

export function quotaPerHour(): number {
  return numberFromEnv("PROXY_SEGMENT_QUOTA_PER_HOUR", 3000);
}

/**
 * Concurrent segment requests allowed for one session.
 *
 * hls.js downloads one segment at a time and prefetches a couple, so 4 leaves
 * headroom for a player that parallelises. A scraper opens tens of connections,
 * which is what this stops.
 */
export function concurrencyLimit(): number {
  return numberFromEnv("PROXY_SEGMENT_CONCURRENCY", 4);
}

export type SegmentBudget = {
  overQuota: boolean;
  overConcurrency: boolean;
  used: number;
  active: number;
  release: () => void;
};

/** Counts one segment request against the session's quota and concurrency. */
export function noteSegment(sessionId: string | null): SegmentBudget {
  const key = sessionId || "anonymous";
  const now = Date.now();
  const window = windows.get(key);

  if (!window || window.expiresAt <= now) {
    windows.set(key, { count: 1, expiresAt: now + 3_600_000 });
  } else {
    window.count += 1;
  }

  const used = windows.get(key)?.count ?? 1;
  const running = (active.get(key) ?? 0) + 1;
  active.set(key, running);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const left = (active.get(key) ?? 1) - 1;
    if (left <= 0) active.delete(key);
    else active.set(key, left);
  };

  if (windows.size > 20_000) {
    for (const [entry, value] of windows) {
      if (value.expiresAt <= now) windows.delete(entry);
    }
  }

  return {
    overQuota: used > quotaPerHour(),
    overConcurrency: running > concurrencyLimit(),
    used,
    active: running,
    release,
  };
}

/**
 * Mode-aware refusal for a session that is over its quota or concurrency.
 *
 * Shadow logs and lets the request through, enforce answers 429 with a retry
 * hint. 429 rather than 403 on purpose: the player treats it as "slow down", not
 * as "this stream is gone", so hls.js retries instead of failing the episode.
 */
export function budgetRefusal(budget: SegmentBudget): Response | null {
  const mode = tier1Mode();
  if (mode === "off" || (!budget.overQuota && !budget.overConcurrency)) return null;

  const reason = budget.overQuota ? "quota" : "concurrency";
  logOnce(`segment_${reason}`, `mode=${mode} used=${budget.used} active=${budget.active}`);

  if (mode === "shadow") return null;

  return new Response(`segment_${reason}`, {
    status: 429,
    headers: {
      "cache-control": "no-store",
      "retry-after": budget.overQuota ? "600" : "1",
    },
  });
}

/**
 * Keeps a concurrency slot until the bytes are done.
 *
 * handleSegment returns a streaming Response, so releasing in a `finally` would
 * free the slot before a single segment byte had been written and the cap would
 * never see a real second connection. The slot is released when the stream ends
 * or the client aborts.
 */
export function holdUntilBodyDone(response: Response, release: () => void): Response {
  const body = response.body;
  if (!body) {
    release();

    return response;
  }

  const reader = body.getReader();
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    release();
  };

  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          releaseOnce();
          controller.close();

          return;
        }
        controller.enqueue(value);
      } catch (error) {
        releaseOnce();
        controller.error(error);
      }
    },
    cancel(reason) {
      releaseOnce();

      return reader.cancel(reason);
    },
  });

  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Test hook. */
export function __resetTier1State() {
  windows.clear();
  active.clear();
  lastLog.clear();
  uaCache.clear();
}

export type TurnstileVerdict = { ok: boolean; skipped: boolean; reason?: string };

export function turnstileEnabled(): boolean {
  return /^(1|true|on|enforce)$/i.test((process.env.TURNSTILE_ENFORCE || "").trim());
}

/**
 * Cloudflare Turnstile verification for the endpoint that mints a stream.
 *
 * Off unless TURNSTILE_ENFORCE is set AND a secret exists, because enforcing it
 * without the client widget on the watch page would refuse every real viewer.
 * The widget half is the follow-up noted in docs/proxy-tier1.md.
 */
export async function verifyTurnstile(
  token: string | null,
  ip: string,
): Promise<TurnstileVerdict> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!turnstileEnabled()) return { ok: true, skipped: true };
  if (!secret) return { ok: true, skipped: true, reason: "no_secret" };
  if (!token) return { ok: false, skipped: false, reason: "missing_token" };

  try {
    const body = new FormData();
    body.set("secret", secret);
    body.set("response", token);
    if (ip) body.set("remoteip", ip);

    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(4_000),
    });
    const result = (await response.json()) as { success?: boolean; "error-codes"?: string[] };

    return result.success
      ? { ok: true, skipped: false }
      : { ok: false, skipped: false, reason: (result["error-codes"] || []).join(",") || "rejected" };
  } catch (error) {
    // A Cloudflare outage must not stop playback: fail open, log, and let the
    // other checks do the work.
    logOnce("turnstile_unreachable", error instanceof Error ? error.message : "fetch failed");

    return { ok: true, skipped: true, reason: "unreachable" };
  }
}
