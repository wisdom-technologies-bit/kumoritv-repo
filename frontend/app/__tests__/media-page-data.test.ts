// /media/[id] renders from our own tables.
//
// The page used to render only when an AniList request succeeded, so a rate
// limit showed "Not Found" for an anime that plainly exists (verified live on
// /media/11061). These tests pin the two halves of the fix: the row mapping, and
// the rule that only a definite "does not exist" may become a 404.

import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { buildMediaPageData } from "@/app/lib/media/page-data";

const row = {
  anilist_id: 11061,
  mal_id: 11061,
  title: "Hunter x Hunter (2011)",
  title_romaji: "HUNTER×HUNTER (2011)",
  title_english: "Hunter x Hunter",
  title_native: "ハンター×ハンター",
  description: "Gon Freecss wants to be a Hunter.",
  cover_url: "https://s4.anilist.co/cover.jpg",
  banner_url: "https://s4.anilist.co/banner.jpg",
  format: "TV",
  status: "FINISHED",
  season: "FALL",
  season_year: 2011,
  total_episodes: 148,
  duration: 23,
  genres: ["Action", "Adventure"],
  score: 89,
  is_adult: false,
};

test("a database row becomes a renderable media page", () => {
  const { media } = buildMediaPageData(
    row,
    [
      { episode_number: 1, air_date: "2011-10-02" },
      { episode_number: 148, air_date: "2014-09-24" },
    ],
    "2026-12-10",
  );

  assert.equal(media.id, 11061);
  assert.equal(media.title.userPreferred, "Hunter x Hunter");
  assert.equal(media.title.romaji, "HUNTER×HUNTER (2011)");
  assert.equal(media.coverImage.extraLarge, "https://s4.anilist.co/cover.jpg");
  assert.equal(media.bannerImage, "https://s4.anilist.co/banner.jpg");
  assert.equal(media.episodes, 148);
  assert.equal(media.averageScore, 89);
  assert.deepEqual(media.genres, ["Action", "Adventure"]);
  assert.deepEqual(media.startDate, { year: 2011, month: 10, day: 2 });
  assert.deepEqual(media.endDate, { year: 2014, month: 9, day: 24 });
});

test("a finished show never advertises a next episode", () => {
  const { media } = buildMediaPageData(
    row,
    [
      { episode_number: 1, air_date: "2011-10-02" },
      { episode_number: 148, air_date: "2014-09-24" },
    ],
    "2026-12-10",
  );

  assert.equal(media.nextAiringEpisode, null);
});

test("a releasing show gets its next upcoming episode from the air dates", () => {
  const { media } = buildMediaPageData(
    { ...row, status: "RELEASING", total_episodes: null },
    [
      { episode_number: 10, air_date: "2026-12-01" },
      { episode_number: 11, air_date: "2026-12-15" },
      { episode_number: 12, air_date: "2026-12-22" },
    ],
    "2026-12-10",
  );

  assert.equal(media.nextAiringEpisode?.episode, 11);
  assert.equal(media.nextAiringEpisode?.airingAt, Math.floor(Date.parse("2026-12-15T00:00:00Z") / 1000));
});

test("no episodes still leaves an endDate object the facts strip can read", () => {
  const { media } = buildMediaPageData({ ...row, season_year: 2011 }, [], "2026-12-10");

  // The page reads `endDate.year` once startDate exists, so it must be an object.
  assert.equal(typeof media.endDate, "object");
  assert.equal(media.endDate?.year, null);
  assert.equal(media.startDate?.year, 2011);
});

test("an empty title column falls back through the other title columns", () => {
  const { media } = buildMediaPageData(
    { ...row, title_english: null, title_romaji: null },
    [],
    "2026-12-10",
  );

  assert.equal(media.title.userPreferred, "Hunter x Hunter (2011)");
});

test("the page only 404s on a definite miss, and has an error boundary", () => {
  const page = fs.readFileSync(
    path.join(process.cwd(), "app/media/[id]/page.tsx"),
    "utf8",
  );

  // Data comes from the shared resolver, not a bare AniList call.
  assert.match(page, /resolveMediaPage/);
  assert.doesNotMatch(page, /getMediaInfoForPage/);

  // notFound() appears once, guarded by the "missing" verdict.
  const notFoundCalls = page.match(/notFound\(\)/g) || [];
  assert.equal(notFoundCalls.length, 1);
  assert.match(page, /if \(resolved\.kind === "missing"\) \{\s*\n\s*notFound\(\);/);

  // An unreachable AniList is a retry, never a 404.
  assert.match(page, /resolved\.kind === "unavailable"\) \{\s*\n\s*throw new Error/);

  // A thrown error renders a page with a way out instead of the RSC digest.
  assert.ok(fs.existsSync(path.join(process.cwd(), "app/media/[id]/error.tsx")));
});
