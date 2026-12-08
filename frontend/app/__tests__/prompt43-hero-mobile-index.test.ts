// The phone hero rail: tapping a cover must open THAT show.
//
// The mobile rail used to pass a handler that read the tapped element's rendered
// text and searched the list for the title in it. Tapping the cover image gives an
// empty string, and tapping the title gives one of three language spans, so the
// lookup returned -1 every time. `wrap(0, length, -1)` then landed on the last
// show in the list, which is why tapping Nia Liston opened PSYREN. The desktop
// rail passed the index and behaved.
//
// These guards keep both rails on the index. A DOM test would need framer-motion,
// swiper and next/image mounted for one click, so this reads the component the
// way the other hero guards do.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const TSX_PATH = join(ROOT, "app/components/HomePage/HeroCarouselHomePage/index.tsx");

const source = readFileSync(TSX_PATH, "utf8");

test("the hero never matches a tap by rendered text", () => {
  assert.doesNotMatch(source, /outerText/, "a tap must never be identified by the element's text");
  assert.doesNotMatch(
    source,
    /handleBcgImgTransition/,
    "the text-matching handler is gone, not just unused",
  );
});

test("both rails open the tapped show by index", () => {
  const indexed = source.match(/handleFunction=\{\(\) => setPage\(\[key, key\]\)\}/g) ?? [];

  assert.equal(
    indexed.length,
    2,
    "the mobile rail and the desktop rail must both pass the index",
  );
});

test("the mobile rail's key is the index in the list the hero renders", () => {
  // The rail slices the SAME banner-filtered list the hero indexes into, so the
  // map key is the array index and not a position in a filtered copy.
  assert.match(source, /animesList\.slice\(0, 9\)\.map\(\(item, key\)/);
  assert.match(source, /animeInfo=\{item as MediaData\}/);
});

test("the hero list is the banner-filtered one, so both rails share indices", () => {
  const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");

  assert.match(page, /listAnimesTrendingWithBackground\s*=\s*listAnimesTrending\.filter\(/);
  assert.match(page, /animesList=\{listAnimesTrendingWithBackground\}/);
});
