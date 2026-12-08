// The footer's "Airing This Week" rail on a phone.
//
// The rail was empty on the live site even after the loader was fixed, because
// the footer stylesheet carried a blanket `@media (max-width: 541px)
// { #info_container a span { display: none } }`. The rail wraps every title in
// spans (one per language, see AnimeTitle), so on a phone every link rendered
// with no text at all while the heading stayed: ten invisible rows. The Discord
// pill's label has its own, more specific rule, so the blanket one only ever
// damaged the rail.
//
// These guards keep the rail's text visible and keep the pill working.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const CSS = readFileSync(join(ROOT, "app/layout/footer/footerComponent.module.css"), "utf8");
const RAIL = readFileSync(
  join(ROOT, "app/layout/footer/components/navLinks/airingThisWeek.tsx"),
  "utf8",
);

test("no footer rule hides every link's spans", () => {
  assert.doesNotMatch(
    CSS,
    /#info_container\s+a\s+span\s*\{/,
    "a blanket `#info_container a span` rule blanks the airing rail on phones",
  );
});

test("no rule hides the spans inside a footer link without naming the social pill", () => {
  // A rule that hides `a span` must be scoped to the pill, the only place a
  // hidden label is intended. Decorative spans (the hairline border) are not
  // links and are left alone.
  const rule = /([^{}]*\ba\s+span[^{}]*)\{([^}]*)\}/g;

  for (const match of CSS.matchAll(rule)) {
    const [, selector, body] = match;

    if (!/display:\s*none/.test(body)) continue;
    assert.match(
      selector,
      /#social_links_container/,
      `this rule blanks every footer link's text: ${selector.trim()}`,
    );
  }
});

test("the Discord pill keeps its own label rule", () => {
  assert.match(
    CSS,
    /#info_container #social_links_container ul li a span/,
    "the pill's label rule is what makes the blanket hide unnecessary",
  );
});

test("the rail renders titles as spans, which is why the rule blanked it", () => {
  assert.match(RAIL, /<AnimeTitle/);
  assert.match(RAIL, /animesReleasingList\.length > 0/, "an empty week shows the empty state");
});
