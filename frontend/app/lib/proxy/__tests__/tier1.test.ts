// Tier 1 stream hardening: the binding, the lifetimes, the limits.
//
// The point of every case here is the same: a copied URL must stop working, and
// a real viewer must never notice. The rollout is staged (off / shadow /
// enforce), so the tests also pin that shadow mode checks but never blocks.
import assert from "node:assert/strict";
import test from "node:test";

import type { ProxyPayload } from "../signing";
import {
  __resetTier1State,
  budgetRefusal,
  checkBinding,
  clientIp,
  concurrencyLimit,
  currentBinding,
  guardProxyRequest,
  holdUntilBodyDone,
  ipSubnet,
  mintSession,
  noteSegment,
  quotaPerHour,
  readSession,
  sessionCookieName,
  tier1Mode,
  tokenTtlSeconds,
  turnstileEnabled,
  uaFingerprint,
  verifyTurnstile,
} from "../tier1";

const SESSION = "0123456789abcdef";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120 Safari/537.36";

function request(headers: Record<string, string> = {}): Request {
  return new Request("https://kumoritv.top/api/proxy/segment?t=x", {
    headers: { "user-agent": UA, "cf-connecting-ip": "203.0.113.7", ...headers },
  });
}

function bound(overrides: Partial<ProxyPayload> = {}): ProxyPayload {
  return {
    u: "https://cdn.example/seg.ts",
    e: Math.floor(Date.now() / 1000) + 60,
    s: SESSION,
    n: "203.0.113.0/24",
    a: "unused",
    ...overrides,
  };
}

const originalMode = process.env.PROXY_TIER1_MODE;
const originalManifestTtl = process.env.PROXY_MANIFEST_TTL_SECONDS;
const originalSegmentTtl = process.env.PROXY_SEGMENT_TTL_SECONDS;
const originalQuota = process.env.PROXY_SEGMENT_QUOTA_PER_HOUR;
const originalConcurrency = process.env.PROXY_SEGMENT_CONCURRENCY;
const originalTurnstile = process.env.TURNSTILE_ENFORCE;
const originalConsoleWarn = console.warn;

test.beforeEach(() => {
  __resetTier1State();
  console.warn = () => {};
  delete process.env.PROXY_TIER1_MODE;
  delete process.env.PROXY_MANIFEST_TTL_SECONDS;
  delete process.env.PROXY_SEGMENT_TTL_SECONDS;
  delete process.env.PROXY_SEGMENT_QUOTA_PER_HOUR;
  delete process.env.PROXY_SEGMENT_CONCURRENCY;
  delete process.env.TURNSTILE_ENFORCE;
});

test.afterEach(() => {
  __resetTier1State();
  console.warn = originalConsoleWarn;
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  restore("PROXY_TIER1_MODE", originalMode);
  restore("PROXY_MANIFEST_TTL_SECONDS", originalManifestTtl);
  restore("PROXY_SEGMENT_TTL_SECONDS", originalSegmentTtl);
  restore("PROXY_SEGMENT_QUOTA_PER_HOUR", originalQuota);
  restore("PROXY_SEGMENT_CONCURRENCY", originalConcurrency);
  restore("TURNSTILE_ENFORCE", originalTurnstile);
});

test("the default mode does nothing at all", async () => {
  assert.equal(tier1Mode(), "off");
  assert.equal(await guardProxyRequest(request(), bound({ s: "someone-else" })), null);
});

test("the mode is read from the environment", () => {
  process.env.PROXY_TIER1_MODE = "shadow";
  assert.equal(tier1Mode(), "shadow");
  process.env.PROXY_TIER1_MODE = "ENFORCE";
  assert.equal(tier1Mode(), "enforce");
  process.env.PROXY_TIER1_MODE = "nonsense";
  assert.equal(tier1Mode(), "off");
});

test("a manifest token is minutes, a segment token is an episode", () => {
  assert.equal(tokenTtlSeconds("manifest"), 120);
  assert.equal(tokenTtlSeconds("segment"), 3600);
  assert.equal(tokenTtlSeconds("asset"), 3600);
});

test("both lifetimes can be tuned without a deploy", () => {
  process.env.PROXY_MANIFEST_TTL_SECONDS = "60";
  process.env.PROXY_SEGMENT_TTL_SECONDS = "1800";

  assert.equal(tokenTtlSeconds("manifest"), 60);
  assert.equal(tokenTtlSeconds("segment"), 1800);
});

test("IPv4 is checked per /24 and IPv6 per /48", () => {
  assert.equal(ipSubnet("203.0.113.7"), "203.0.113.0/24");
  assert.equal(ipSubnet("203.0.113.240"), "203.0.113.0/24");
  assert.equal(ipSubnet("198.51.100.9"), "198.51.100.0/24");
  assert.equal(ipSubnet("::ffff:203.0.113.7"), "203.0.113.0/24");
  assert.equal(ipSubnet("2001:db8:abcd:12::1"), "2001:db8:abcd::/48");
  assert.equal(ipSubnet(""), "");
});

test("the client address prefers Cloudflare's header, and never the caller's entry", () => {
  assert.equal(clientIp(request()), "203.0.113.7");
  // The first forwarded entry is whatever the caller typed. This test used to
  // assert it was used, which is the bug: it let a rotated header mint a fresh
  // rate-limit bucket and a fresh subnet. The last entry is the one a proxy
  // appended, so that is the one that counts.
  assert.equal(
    clientIp(request({ "cf-connecting-ip": "", "x-forwarded-for": "198.51.100.4, 10.0.0.1" })),
    "10.0.0.1",
  );
});

test("a token minted before binding existed is allowed and reported as legacy", async () => {
  const verdict = await checkBinding({ u: "https://cdn.example/s.ts", e: 9_999_999_999 }, request());

  assert.equal(verdict.ok, true);
  assert.equal(verdict.legacy, true);
});

test("the same viewer passes every check", async () => {
  const req = request({ cookie: `${sessionCookieName()}=${SESSION}` });
  const fingerprint = await uaFingerprint(req);
  const verdict = await checkBinding(bound({ a: fingerprint }), req);

  assert.deepEqual(verdict, { ok: true });
});

test("a copied URL fails on the session first", async () => {
  const req = request({ cookie: `${sessionCookieName()}=ffffffffffffffff` });
  const verdict = await checkBinding(bound(), req);

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "session");
});

test("a different network fails even with the cookie", async () => {
  const req = request({
    cookie: `${sessionCookieName()}=${SESSION}`,
    "cf-connecting-ip": "198.51.100.9",
  });
  const verdict = await checkBinding(bound(), req);

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "subnet");
});

test("a different player on the same network fails on the user agent", async () => {
  const req = request({
    cookie: `${sessionCookieName()}=${SESSION}`,
    "user-agent": "VLC/3.0.20 LibVLC/3.0.20",
  });
  const fingerprint = await uaFingerprint(req);
  const verdict = await checkBinding(bound({ a: "0123456789abcdef" }), req);

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "agent");
  assert.notEqual(fingerprint, "0123456789abcdef");
});

test("a browser with cookies blocked still plays, because the other checks pass", async () => {
  const req = request();
  const fingerprint = await uaFingerprint(req);
  const verdict = await checkBinding(bound({ a: fingerprint }), req);

  assert.deepEqual(verdict, { ok: true });
});

test("shadow mode checks but never blocks", async () => {
  process.env.PROXY_TIER1_MODE = "shadow";
  const req = request({ cookie: `${sessionCookieName()}=ffffffffffffffff` });

  assert.equal(await guardProxyRequest(req, bound()), null);
});

test("enforce mode refuses a mismatched token", async () => {
  process.env.PROXY_TIER1_MODE = "enforce";
  const req = request({ cookie: `${sessionCookieName()}=ffffffffffffffff` });
  const response = await guardProxyRequest(req, bound());

  assert.ok(response);
  assert.equal(response.status, 403);
  assert.match(await response.text(), /binding_mismatch:session/);
});

test("enforce mode still lets the matching viewer through", async () => {
  process.env.PROXY_TIER1_MODE = "enforce";
  const req = request({ cookie: `${sessionCookieName()}=${SESSION}` });

  assert.equal(await guardProxyRequest(req, bound({ a: await uaFingerprint(req) })), null);
});

test("a minted session is opaque, hex and long enough", () => {
  const session = mintSession();

  assert.match(session, /^[0-9a-f]{32}$/);
  assert.notEqual(session, mintSession());
});

test("the session cookie is read from the request and junk is ignored", () => {
  const good = request({ cookie: `other=1; ${sessionCookieName()}=${SESSION}; another=2` });
  const bad = request({ cookie: `${sessionCookieName()}=../../etc/passwd` });

  assert.equal(readSession(good), SESSION);
  assert.equal(readSession(bad), null);
  assert.equal(readSession(request()), null);
});

test("the binding for a fresh request carries session, subnet and agent", async () => {
  const req = request({ cookie: `${sessionCookieName()}=${SESSION}` });
  const binding = await currentBinding(req, SESSION);

  assert.deepEqual(Object.keys(binding).sort(), ["a", "n", "s"]);
  assert.equal(binding.s, SESSION);
  assert.equal(binding.n, "203.0.113.0/24");
});

test("the quota is counted per session and can be tuned", () => {
  process.env.PROXY_SEGMENT_QUOTA_PER_HOUR = "3";

  assert.equal(quotaPerHour(), 3);

  const budgets = [1, 2, 3, 4].map(() => noteSegment(SESSION));
  assert.deepEqual(
    budgets.map((budget) => budget.overQuota),
    [false, false, false, true],
  );
  budgets.forEach((budget) => budget.release());
});

test("concurrency counts the requests in flight and frees them again", () => {
  process.env.PROXY_SEGMENT_CONCURRENCY = "2";

  assert.equal(concurrencyLimit(), 2);

  const first = noteSegment(SESSION);
  const second = noteSegment(SESSION);
  const third = noteSegment(SESSION);

  assert.deepEqual(
    [first.overConcurrency, second.overConcurrency, third.overConcurrency],
    [false, false, true],
  );

  // Free every slot, then the next request is a normal one again.
  [first, second, third].forEach((budget) => budget.release());
  const fourth = noteSegment(SESSION);

  assert.equal(fourth.overConcurrency, false);
  fourth.release();
});

test("a slot is held until the bytes are done", async () => {
  process.env.PROXY_SEGMENT_CONCURRENCY = "1";
  let released = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });

  const held = holdUntilBodyDone(new Response(body, { status: 206 }), () => {
    released = true;
  });

  assert.equal(released, false, "the slot must not be freed before the body is read");
  assert.equal(held.status, 206);

  await held.arrayBuffer();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(released, true);
});

test("an over-limit session is refused with 429 only in enforce mode", () => {
  process.env.PROXY_SEGMENT_QUOTA_PER_HOUR = "1";
  noteSegment(SESSION);
  const over = noteSegment(SESSION);

  assert.equal(budgetRefusal(over), null, "off and shadow never block");

  process.env.PROXY_TIER1_MODE = "enforce";
  const refused = budgetRefusal(over);

  assert.ok(refused);
  assert.equal(refused.status, 429);
  over.release();
});

test("Turnstile is off unless asked for, and needs no network to say so", async () => {
  assert.equal(turnstileEnabled(), false);
  assert.deepEqual(await verifyTurnstile(null, "203.0.113.7"), { ok: true, skipped: true });

  process.env.TURNSTILE_ENFORCE = "1";
  assert.equal(turnstileEnabled(), true);
  // No secret configured: still open, so a half-finished rollout cannot lock the
  // player out.
  assert.deepEqual(await verifyTurnstile(null, "203.0.113.7"), {
    ok: true,
    skipped: true,
    reason: "no_secret",
  });
});

test("an enforced Turnstile rejects a missing token before it calls out", async () => {
  process.env.TURNSTILE_ENFORCE = "1";
  process.env.TURNSTILE_SECRET_KEY = "secret";

  const verdict = await verifyTurnstile(null, "203.0.113.7");

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "missing_token");
  delete process.env.TURNSTILE_SECRET_KEY;
});

// The limiter and the subnet binding are only as good as the address they read.
// The header a caller writes must never decide which bucket they land in.
// `request()` seeds cf-connecting-ip, so these cases build a bare request and
// add exactly the headers under test.
function bare(headers: Record<string, string> = {}): Request {
  return new Request("https://kumoritv.top/api/proxy/segment?t=x", {
    headers: { "user-agent": UA, ...headers },
  });
}

test("cf-connecting-ip wins over a forwarded list the caller wrote", () => {
  const req = bare({
    "cf-connecting-ip": "203.0.113.7",
    "x-forwarded-for": "10.9.9.9, 198.51.100.4",
  });

  assert.equal(clientIp(req), "203.0.113.7");
});

test("x-real-ip is used when Cloudflare's header is absent", () => {
  const req = bare({
    "x-real-ip": "203.0.113.7",
    "x-forwarded-for": "10.9.9.9",
  });

  assert.equal(clientIp(req), "203.0.113.7");
});

test("a forwarded list is read from the end, where the proxy appended", () => {
  // The caller prepends a value; the hop we trust appends the real peer.
  const req = bare({ "x-forwarded-for": "10.9.9.9, 203.0.113.7" });

  assert.equal(clientIp(req), "203.0.113.7");
});

test("a rotated junk header cannot mint a bucket", () => {
  for (const junk of ["", "unknown", "not-an-ip", "999.1.1.1", "1.2.3", "<script>"]) {
    const req = bare({ "x-forwarded-for": junk });
    assert.equal(clientIp(req), "", `expected "" for ${JSON.stringify(junk)}`);
  }
});

test("an IPv4-mapped IPv6 address is the IPv4 client", () => {
  const req = bare({ "cf-connecting-ip": "::ffff:203.0.113.7" });

  assert.equal(clientIp(req), "203.0.113.7");
  assert.equal(ipSubnet(clientIp(req)), "203.0.113.0/24");
});
