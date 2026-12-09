// The widget half of the Turnstile gate.
//
// The contract that matters: with no site key the client must be completely
// inert (no script, no header, no challenge), because most deploys will not have
// Turnstile set up. And a token must never be sent as an empty header, because
// the route reads a present-but-empty token as a failed challenge.
import assert from "node:assert/strict";
import test from "node:test";

import {
  challengeHeaders,
  streamChallengeConfigured,
  turnstileSiteKey,
} from "../token";

const KEY = "NEXT_PUBLIC_TURNSTILE_SITE_KEY";

test("no site key means the widget is inert", () => {
  delete process.env[KEY];

  assert.equal(turnstileSiteKey(), "");
  assert.equal(streamChallengeConfigured(), false);
  assert.deepEqual(challengeHeaders(null), {});
});

test("a site key turns the widget on, and is trimmed", () => {
  process.env[KEY] = "  0x4AAAAAAA  ";

  assert.equal(turnstileSiteKey(), "0x4AAAAAAA");
  assert.equal(streamChallengeConfigured(), true);

  delete process.env[KEY];
});

test("the token rides in x-turnstile-token and never as an empty header", () => {
  assert.deepEqual(challengeHeaders("tok_123"), {
    "x-turnstile-token": "tok_123",
  });
  assert.deepEqual(challengeHeaders("  tok_123  "), {
    "x-turnstile-token": "tok_123",
  });

  for (const empty of [null, undefined, "", "   "]) {
    assert.deepEqual(challengeHeaders(empty), {});
  }
});
