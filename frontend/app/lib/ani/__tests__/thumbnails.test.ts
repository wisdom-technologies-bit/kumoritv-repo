// The ani path and the scrub preview.
//
// The route forced `thumbnails: null` on the ani branch, so even once the API
// exposed the provider's storyboard the player still had no preview while the
// Anivexa source did. buildAniWinner now carries it in the same shape
// normalizeSubtitles returns, and the route signs it with the same proxy call.
import assert from "node:assert/strict";
import test from "node:test";

import { buildAniWinner } from "../stream";
import type { AniStreamResponse } from "../types";

function stream(overrides: Partial<AniStreamResponse> = {}): AniStreamResponse {
  return {
    provider: "anikoto",
    stream_type: "hls",
    master_url: "https://fetch.example/hls/show/1080/master.m3u8",
    variants: [
      {
        quality: "1080p",
        height: 1080,
        playlist_url: "https://fetch.example/hls/show/1080/index.m3u8",
        playable: true,
      },
    ],
    subtitles: [
      {
        url: "https://subs.example/en.vtt",
        label: "English",
        language: "en",
        kind: "full",
        format: "vtt",
        // mapAniSubtitles only keeps a track the API marked playable.
        playable: true,
      },
    ],
    headers_required: { master_playlist: { Referer: "https://megaplay.buzz/" } },
    ...overrides,
  };
}

test("the sprite the API exposes reaches the winner in the route's shape", () => {
  const winner = buildAniWinner(stream({ thumbnails_vtt: "https://subs.example/sprite.vtt" }), "en");

  assert.ok(winner);
  assert.deepEqual(winner.thumbnails, {
    upstreamUrl: "https://subs.example/sprite.vtt",
    format: "vtt",
  });
});

test("an episode without a sprite says so instead of inventing one", () => {
  const winner = buildAniWinner(stream(), "en");

  assert.ok(winner);
  assert.equal(winner.thumbnails, null);
});

test("only an absolute http(s) sprite is signed", () => {
  for (const value of ["", "   ", "/sprite.vtt", "javascript:alert(1)", "data:text/vtt,x"]) {
    const winner = buildAniWinner(stream({ thumbnails_vtt: value }), "en");

    assert.ok(winner);
    assert.equal(winner.thumbnails, null, `${JSON.stringify(value)} must not be proxied`);
  }
});

test("a sprite is never listed as a subtitle", () => {
  const winner = buildAniWinner(stream({ thumbnails_vtt: "https://subs.example/sprite.vtt" }), "en");

  assert.ok(winner);
  assert.equal(winner.subtitles.length, 1);
  assert.ok(
    winner.subtitles.every((track) => !/sprite/i.test(track.url)),
    "the storyboard must not appear as a caption track",
  );
});

test("a padded url is trimmed before it is signed", () => {
  const winner = buildAniWinner(stream({ thumbnails_vtt: "  https://subs.example/sprite.vtt  " }), "en");

  assert.ok(winner);
  assert.equal(winner.thumbnails?.upstreamUrl, "https://subs.example/sprite.vtt");
});
