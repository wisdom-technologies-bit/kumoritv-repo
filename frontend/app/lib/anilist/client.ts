export class AniListUnavailableError extends Error {
  constructor(message = 'AniList is unavailable') {
    super(message);
    this.name = 'AniListUnavailableError';
  }
}

/**
 * AniList is rate limiting us (HTTP 429, or our own 24-per-minute slot window is
 * full). It is NOT a statement about the media: the same id will succeed later,
 * so callers must never treat it as "not found" or burn a retry attempt on it.
 */
export class AniListRateLimitedError extends AniListUnavailableError {
  constructor(message = 'AniList rate limited', public retryAfterMs = 60000) {
    super(message);
    this.name = 'AniListRateLimitedError';
  }
}

/** The media really does not exist on AniList (a 404, or `Media: null`). */
export class AniListNotFoundError extends AniListUnavailableError {
  constructor(message = 'AniList media not found') {
    super(message);
    this.name = 'AniListNotFoundError';
  }
}

/** AniList answers "Too Many Requests" in the GraphQL body as well as over HTTP. */
function isRateLimitBody(body: string) {
  return /too many requests|rate.?limit|429/i.test(body);
}

const requestTimes: number[] = [];
const lastGoodResults = new Map<string, unknown>();

function cacheKey(query: string, variables: Record<string, unknown>) {
  return `${query}:${JSON.stringify(variables, Object.keys(variables).sort())}`;
}

function stale<T>(key: string): T | undefined {
  return lastGoodResults.get(key) as T | undefined;
}

/** Stale answers are the point, but the map is per process and must not grow forever. */
const STALE_LIMIT = 500;

function remember(key: string, value: unknown) {
  lastGoodResults.delete(key);
  lastGoodResults.set(key, value);
  while (lastGoodResults.size > STALE_LIMIT) {
    const oldest = lastGoodResults.keys().next();
    if (oldest.done) break;
    lastGoodResults.delete(oldest.value);
  }
}

function normalizeTitles(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach(normalizeTitles);
    return;
  }
  const object = value as Record<string, unknown>;
  const title = object.title;
  if (title && typeof title === 'object') {
    const titleObject = title as Record<string, unknown>;
    titleObject.userPreferred = titleObject.english || titleObject.romaji || titleObject.native;
  }
  Object.values(object).forEach(normalizeTitles);
}

const SLOT_WINDOW_MS = 60_000;
const SLOT_POLL_MS = 250;
const DEFAULT_SLOTS_PER_WINDOW = 110;
const DEFAULT_SLOT_WAIT_MS = 2_500;

/**
 * Our own budget per minute.
 *
 * It used to be 24: one /schedule load is 8 calls, so a couple of page views
 * emptied the window and every request after that was answered with an empty
 * list, or with a 404. It was then raised to 60, still under AniList's own 90.
 *
 * Now 110 by default, on purpose: the interactive surfaces (search dropdown,
 * browse menus) no longer come through here at all, so what is left is the
 * server-rendered pages and the import pipeline, and a week of schedule plus a
 * few cold media pages should never queue behind each other. AniList's real
 * ceiling is 90/min, so expect its 429s first now; anilistFetch already
 * honours Retry-After, retries once and falls back to the last good answer.
 * Override with ANILIST_SLOTS_PER_MINUTE.
 */
function slotBudget(): number {
  const configured = Number(process.env.ANILIST_SLOTS_PER_MINUTE);

  return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : DEFAULT_SLOTS_PER_WINDOW;
}

/** How long one call may wait for a slot before we answer honestly instead. */
function slotWaitBudgetMs(): number {
  const configured = Number(process.env.ANILIST_SLOT_WAIT_MS);

  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_SLOT_WAIT_MS;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Returns 0 when a slot was taken, otherwise how long to wait for the next one. */
function acquireSlot(now = Date.now()): number {
  while (requestTimes[0] && now - requestTimes[0] >= SLOT_WINDOW_MS) requestTimes.shift();
  if (requestTimes.length >= slotBudget()) {
    return Math.max(250, SLOT_WINDOW_MS - (now - (requestTimes[0] as number)) + 10);
  }
  requestTimes.push(now);
  return 0;
}

/**
 * Takes a slot, waiting for one when the window is full.
 *
 * Throwing the instant the window filled is what turned a busy minute into "no
 * results" everywhere: the callers catch, return [], and the page claims the
 * anime does not exist. Waiting a second and a bit absorbs a burst instead. A
 * wait longer than the budget is still reported, so a saturated minute is never
 * hidden behind an empty page.
 */
async function acquireSlotWithin(budgetMs: number): Promise<number> {
  const started = Date.now();
  let waited = acquireSlot();

  while (waited > 0) {
    const pause = Math.min(waited, SLOT_POLL_MS);
    if (Date.now() - started + pause > budgetMs) return waited;
    await sleep(pause);
    waited = acquireSlot();
  }

  return 0;
}

// One warning per run (a 60s window) instead of one per failed media.
let lastRateLimitLog = 0;
function logRateLimitOnce(message: string) {
  const now = Date.now();
  if (now - lastRateLimitLog < SLOT_WINDOW_MS) return;
  lastRateLimitLog = now;
  console.warn(`[AniList] rate limited: ${message}`);
}

export type AniListFetchOptions = {
  /** Overrides ANILIST_SLOT_WAIT_MS for this call. 0 = never wait. */
  waitMs?: number;
};

export async function anilistFetch<T>(
  query: string,
  variables: Record<string, unknown>,
  options: AniListFetchOptions = {},
): Promise<T> {
  const key = cacheKey(query, variables);
  const waited = await acquireSlotWithin(options.waitMs ?? slotWaitBudgetMs());
  if (waited > 0) {
    const cached = stale<T>(key);
    if (cached !== undefined) return cached;
    // Distinguishable on purpose: this is OUR throttle, not a missing media.
    logRateLimitOnce(`request throttle is full, retry in ${waited}ms`);
    throw new AniListRateLimitedError('AniList rate limited (local throttle)', waited);
  }

  const endpoint = process.env.ANILIST_API_URL || 'https://graphql.anilist.co';
  let response: Response;
  let retried429 = false;
  let lastRetryAfterMs = 0;
  try {
    while (true) {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(10000),
      });
      if (response.status !== 429 || retried429) break;
      const retryAfter = Number(response.headers.get('Retry-After') || 0);
      lastRetryAfterMs = Math.max(0, retryAfter) * 1000;
      logRateLimitOnce(`HTTP 429${retryAfter ? `; retry-after=${retryAfter}s` : ''}`);
      // Honour Retry-After when the server tells us a short wait; a long one is
      // reported to the caller instead of blocking a cron run on it.
      if (retryAfter > 3) break;
      retried429 = true;
      await new Promise((resolve) => setTimeout(resolve, Math.max(250, retryAfter * 1000)));
      if ((await acquireSlotWithin(0)) > 0) break;
    }
    if (response.status === 429) {
      throw new AniListRateLimitedError('AniList rate limited (HTTP 429)', lastRetryAfterMs || 60000);
    }
    if (!response.ok) throw new AniListUnavailableError(`AniList HTTP ${response.status}`);
    const payload = (await response.json()) as { data?: T; errors?: unknown[] };
    if (payload.errors?.length || payload.data === undefined) {
      // "Too Many Requests" arrives as a GraphQL error, not only as HTTP 429.
      if (isRateLimitBody(JSON.stringify(payload.errors ?? []))) {
        throw new AniListRateLimitedError('AniList rate limited (GraphQL)', 60000);
      }
      throw new AniListUnavailableError('AniList GraphQL error');
    }
    normalizeTitles(payload.data);
    remember(key, payload.data);
    return payload.data;
  } catch (error) {
    const cached = stale<T>(key);
    if (cached !== undefined) return cached;
    if (error instanceof AniListUnavailableError) throw error;
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new AniListRateLimitedError('AniList request timed out', 60000);
    }
    throw new AniListUnavailableError(error instanceof Error ? error.message : 'AniList request failed');
  }
}

/** Test hook: forget the slot window and every stale result. */
export function __resetAnilistClientState() {
  requestTimes.length = 0;
  lastGoodResults.clear();
  lastRateLimitLog = 0;
}
