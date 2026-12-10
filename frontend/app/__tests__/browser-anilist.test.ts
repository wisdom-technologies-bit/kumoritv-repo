// The header search dropdown and the browse menus read AniList from the
// visitor's browser. What matters, and what used to be broken:
//
//   - the request goes to graphql.anilist.co, not to /api/anilist/medias;
//   - an empty answer and a failed answer are different things, so a rate limit
//     can never be rendered as "No results for ...".

import assert from "node:assert/strict";
import test from "node:test";
import { getBrowseList, getSearchResults } from "@/app/api/anilist/anilistMedias";

type Call = { url: string; body: any };

function stubFetch(responder: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const original = globalThis.fetch;

  globalThis.fetch = (async (input: any, init: any) => {
    const call = { url: String(input), body: init?.body ? JSON.parse(init.body) : null };
    calls.push(call);

    return responder(call);
  }) as typeof fetch;

  return { calls, restore: () => { globalThis.fetch = original; } };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("search posts straight to AniList from the browser", async () => {
  const stub = stubFetch(() =>
    json({
      data: {
        Page: {
          media: [
            {
              id: 21,
              title: { romaji: "ONE PIECE", english: "One Piece", native: "ワンピース" },
              coverImage: { large: "cover.jpg" },
            },
          ],
        },
      },
    }),
  );

  try {
    const outcome = await getSearchResults({ query: "one piece direct" });

    assert.equal(stub.calls.length, 1);
    assert.ok(
      stub.calls[0].url.endsWith("graphql.anilist.co"),
      `expected AniList's endpoint, got ${stub.calls[0].url}`,
    );
    assert.ok(!stub.calls[0].url.includes("/api/anilist/medias"));
    assert.equal(stub.calls[0].body.variables.search, "one piece direct");
    assert.equal(stub.calls[0].body.variables.isAdult, false);

    assert.equal(outcome.status, "ok");
    if (outcome.status !== "ok") return;
    assert.equal(outcome.results.length, 1);
    assert.equal(outcome.results[0].title.userPreferred, "One Piece");
  } finally {
    stub.restore();
  }
});

test("an empty AniList page is an empty result, not an error", async () => {
  const stub = stubFetch(() => json({ data: { Page: { media: [] } } }));

  try {
    const outcome = await getSearchResults({ query: "zzzz no such anime" });

    assert.equal(outcome.status, "ok");
    if (outcome.status !== "ok") return;
    assert.deepEqual(outcome.results, []);
  } finally {
    stub.restore();
  }
});

test("a rate limit is reported as an error, never as no results", async () => {
  const stub = stubFetch(() => json({ errors: [{ message: "Too Many Requests" }] }, 429));

  try {
    const outcome = await getSearchResults({ query: "naruto rate limited" });

    // One retry, then an honest failure.
    assert.equal(stub.calls.length, 2);
    assert.equal(outcome.status, "error");
    if (outcome.status !== "error") return;
    assert.match(outcome.message, /rate limit/i);
  } finally {
    stub.restore();
  }
});

test("an aborted search does not retry", async () => {
  const stub = stubFetch(() => json({ data: { Page: { media: [] } } }));
  const controller = new AbortController();

  controller.abort();

  try {
    const outcome = await getSearchResults({ query: "cancelled query", signal: controller.signal });

    assert.equal(stub.calls.length, 0);
    assert.equal(outcome.status, "error");
  } finally {
    stub.restore();
  }
});

test("the browse menu mirrors the server defaults", async () => {
  const stub = stubFetch(() => json({ data: { Page: { media: [{ id: 1, title: { romaji: "A" } }] } } }));

  try {
    const outcome = await getBrowseList({ type: "ANIME" });

    assert.equal(outcome.status, "ok");
    assert.equal(stub.calls[0].body.variables.format, "TV");
    assert.equal(stub.calls[0].body.variables.sort, "TRENDING_DESC");
    assert.equal(stub.calls[0].body.variables.isAdult, false);
  } finally {
    stub.restore();
  }
});
