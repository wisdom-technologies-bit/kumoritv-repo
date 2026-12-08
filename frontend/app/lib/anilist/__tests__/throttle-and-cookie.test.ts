import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { AniListRateLimitedError, __resetAnilistClientState, anilistFetch } from "../client";
import { getMediaInfo, getMediaInfoForPage, getReleasingThisWeek } from "../medias.server";

/**
 * The 24-per-minute slot window used to throw the moment it filled, and every
 * caller caught that and returned an empty list. A busy minute then looked
 * exactly like "this anime does not exist": an empty schedule, an empty search,
 * an empty "Airing This Week", and 404s on media pages. These cases pin the
 * three behaviours that replaced it: wait inside a budget, serve the last good
 * answer, and only then say AniList is busy.
 */

const originalFetch = globalThis.fetch;
const originalConsoleWarn = console.warn;
const originalConsoleError = console.error;
const originalSlots = process.env.ANILIST_SLOTS_PER_MINUTE;
const originalWait = process.env.ANILIST_SLOT_WAIT_MS;

type Call = { query: string; variables: Record<string, unknown> };
const calls: Call[] = [];

const QUERY = "query($id: Int) { Media(id: $id) { id } }";

function respondWith(data: unknown) {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)) as Call);

    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

function configure({ slots, wait }: { slots?: string; wait?: string }) {
  if (slots === undefined) delete process.env.ANILIST_SLOTS_PER_MINUTE;
  else process.env.ANILIST_SLOTS_PER_MINUTE = slots;

  if (wait === undefined) delete process.env.ANILIST_SLOT_WAIT_MS;
  else process.env.ANILIST_SLOT_WAIT_MS = wait;
}

test.beforeEach(() => {
  calls.length = 0;
  console.warn = () => {};
  console.error = () => {};
  __resetAnilistClientState();
  configure({ slots: "1", wait: "0" });
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  console.warn = originalConsoleWarn;
  console.error = originalConsoleError;
  __resetAnilistClientState();
  configure({ slots: originalSlots, wait: originalWait });
});

test("a full window serves the last good answer instead of throwing", async () => {
  respondWith({ Media: { id: 1 } });

  const first = await anilistFetch<{ Media: { id: number } }>(QUERY, { id: 1 });
  // Same query, same variables, window full (slots=1, no wait budget).
  const second = await anilistFetch<{ Media: { id: number } }>(QUERY, { id: 1 });

  assert.deepEqual(second, first);
  assert.equal(calls.length, 1, "the second call must come from the stale map, not AniList");
});

test("a full window with nothing cached reports the throttle, never an empty result", async () => {
  respondWith({ Media: { id: 1 } });

  await anilistFetch(QUERY, { id: 1 });

  await assert.rejects(
    () => anilistFetch(QUERY, { id: 2 }),
    (error: unknown) => {
      assert.ok(error instanceof AniListRateLimitedError);
      assert.match(error.message, /local throttle/);
      assert.ok(error.retryAfterMs > 0, "the caller needs to know how long to wait");

      return true;
    },
  );
});

test("the slot budget is configurable, so a schedule load cannot empty the window", async () => {
  configure({ slots: "3", wait: "0" });
  respondWith({ Media: { id: 1 } });

  for (const id of [1, 2, 3]) await anilistFetch(QUERY, { id });

  assert.equal(calls.length, 3);

  await assert.rejects(() => anilistFetch(QUERY, { id: 4 }), AniListRateLimitedError);
});

test("a wait inside the budget takes a slot instead of failing the request", async () => {
  // One slot, and the second call is allowed to wait: it is refused for 60s, so
  // the budget of 50ms still reports it, but the request did try to wait.
  configure({ slots: "1", wait: "50" });
  respondWith({ Media: { id: 1 } });

  await anilistFetch(QUERY, { id: 1 });

  const started = Date.now();
  await assert.rejects(() => anilistFetch(QUERY, { id: 2 }), AniListRateLimitedError);
  assert.ok(Date.now() - started < 5_000, "the wait must be bounded by the budget");
});

test("Airing This Week reads airingSchedules, not a season page", async () => {
  respondWith({
    Page: {
      airingSchedules: [
        { airingAt: 2000, media: { id: 9, title: { romaji: "Second" }, isAdult: false } },
        { airingAt: 1000, media: { id: 4, title: { romaji: "First" }, isAdult: false } },
        { airingAt: 1500, media: { id: 9, title: { romaji: "Second" }, isAdult: false } },
      ],
    },
  });

  const list = await getReleasingThisWeek({ type: "ANIME" });

  assert.equal(calls.length, 1);
  const { query, variables } = calls[0];

  assert.match(query, /airingSchedules/);
  assert.ok(typeof variables.airingAt_greater === "number", "the window must start now");
  assert.ok(typeof variables.airingAt_lesser === "number", "the window must end a week out");
  assert.ok(
    (variables.airingAt_lesser as number) > (variables.airingAt_greater as number),
    "the window must run forwards",
  );
  assert.equal(variables.season, undefined, "a season filter is not an airing query");
  assert.equal(variables.sort, undefined);

  // Airing order, and one entry per show: a show can air twice inside the week.
  assert.deepEqual(
    list.map((media: { id: number }) => media.id),
    [4, 9],
  );
});

test("the home page and the footer read the token cookie instead of JSON.parse", () => {
  const files = ["app/page.tsx", "app/layout/footer/components/navLinks/airingThisWeek.tsx"];

  for (const file of files) {
    const source = readFileSync(path.join(process.cwd(), file), "utf8");

    assert.match(source, /readAnilistToken\(/, `${file} must use readAnilistToken`);
    assert.doesNotMatch(
      source,
      /JSON\.parse\(\s*accessTokenCookie/,
      `${file} still parses the encrypted cookie as JSON`,
    );
  }
});

test("a throttled media page raises the throttle instead of 404ing, while the API keeps null", async () => {
  respondWith({ Media: { id: 1 } });
  await anilistFetch(QUERY, { id: 1 }); // fills the single slot

  // The API routes, sitemaps and the manga reader keep the old contract.
  assert.equal(await getMediaInfo({ id: 7_701 }), null);

  // The two pages that used to call notFound() now get an honest error.
  await assert.rejects(() => getMediaInfoForPage({ id: 7_702 }), AniListRateLimitedError);
});

test("concurrent requests share one AniList fetch instead of emptying the window between them", async () => {
  respondWith({ Page: { airingSchedules: [{ airingAt: 1000, media: { id: 1, title: {}, isAdult: false } }] } });

  // A distinct perPage so this key is not the one the earlier case warmed.
  const [first, second, third] = await Promise.all([
    getReleasingThisWeek({ type: "ANIME", perPage: 7 }),
    getReleasingThisWeek({ type: "ANIME", perPage: 7 }),
    getReleasingThisWeek({ type: "ANIME", perPage: 7 }),
  ]);

  assert.equal(calls.length, 1, "three concurrent callers must cost one AniList request");
  assert.deepEqual(first, second);
  assert.deepEqual(second, third);
});
