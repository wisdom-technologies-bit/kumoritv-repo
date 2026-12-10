import { AiringMediaResult, MediaData, TrendingMediaResult } from '@/app/ts/interfaces/anilistMediaData';
import { ANILIST_GRAPHQL_URL } from '@/app/lib/anilist/endpoint';
import { requestMedias } from '@/app/lib/anilist/queries';

/*
 * Browser-side AniList reads for the interactive surfaces.
 *
 * The header search dropdown and the header browse menus talk to
 * graphql.anilist.co from the visitor's own browser, the way upstream does.
 * Two things follow from that, and they are the reason this file exists:
 *
 *   1. They no longer spend the server's shared AniList budget, so a busy
 *      minute on the site cannot turn one visitor's search into "no results".
 *   2. A failure is reported as a failure. The old path went through
 *      /api/anilist/medias, whose server helpers end in `catch { return [] }`,
 *      so a rate limit reached the viewer as "No results for ...".
 *
 * The server-rendered surfaces (home rows, schedule, media and watch pages)
 * keep their cached server reads: those are the ones a crawler has to see.
 */

/** AniList's public endpoint, overridable with NEXT_PUBLIC_ANILIST_API_URL. */
const ADULT_COOKIE = 'is_adult_content_enabled';
const REQUEST_TIMEOUT_MS = 8000;
const RETRY_DELAY_MS = 300;
/** Repeated keystrokes in one session should not re-ask AniList every time. */
const CACHE_TTL_MS = 60_000;
const CACHE_LIMIT = 30;

export type AniListOutcome<T> =
  | { status: 'ok'; results: T[] }
  | { status: 'error'; message: string };

/**
 * Same rule the server uses: adult titles are hidden unless the visitor turned
 * them on. The cookie is the guest switch; a signed-in profile wins on the
 * server, and the server keeps this cookie in sync, so reading it here matches
 * what the server-rendered pages show.
 */
function adultIsHidden(): boolean {
  if (typeof document === 'undefined') return true;

  const match = document.cookie.match(new RegExp(`(?:^|; )${ADULT_COOKIE}=([^;]*)`));
  const value = decodeURIComponent(match?.[1] ?? '').trim().toLowerCase();

  return value !== 'true';
}

/** `userPreferred` is not a field AniList fills in; the server derives it too. */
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

const cache = new Map<string, { at: number; results: unknown[] }>();

function readCache<T>(key: string): T[] | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);

    return undefined;
  }

  return hit.results as T[];
}

function writeCache(key: string, results: unknown[]) {
  cache.delete(key);
  cache.set(key, { at: Date.now(), results });
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

class AniListBrowserError extends Error {}

/**
 * One POST to AniList, retried once.
 *
 * A 429 or a 5xx is retried after a short pause because AniList answers in
 * bursts; anything else is reported. The caller's AbortSignal (a new keystroke)
 * cancels without retrying.
 */
async function anilistQuery<T>(
  query: string,
  variables: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  let lastError = 'AniList did not answer';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) throw new AniListBrowserError('cancelled');

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await fetch(ANILIST_GRAPHQL_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: controller.signal,
        cache: 'no-store',
      });

      if (response.ok) {
        const payload = (await response.json()) as { data?: T; errors?: { message?: string }[] };

        if (!payload.errors?.length && payload.data !== undefined) {
          normalizeTitles(payload.data);

          return payload.data;
        }

        lastError = payload.errors?.[0]?.message || 'AniList rejected the request';
      } else if (response.status === 429) {
        lastError = 'AniList is rate limiting this browser';
      } else {
        lastError = `AniList answered ${response.status}`;
      }
    } catch {
      if (signal?.aborted) throw new AniListBrowserError('cancelled');

      lastError = 'Could not reach AniList';
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }

    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }

  throw new AniListBrowserError(lastError);
}

function toOutcome<T>(error: unknown): AniListOutcome<T> {
  return {
    status: 'error',
    message: error instanceof Error && error.message ? error.message : 'AniList request failed',
  };
}

const SEARCH_QUERY = requestMedias('$search: String', ', search: $search');
const LIST_QUERY = requestMedias();

/**
 * The header search dropdown.
 *
 * An empty list means "AniList has nothing for that query". A rate limit, a
 * timeout or an offline browser is `status: 'error'`, which the panel shows as
 * a retry instead of the misleading "No results".
 */
export async function getSearchResults({
  query,
  signal,
}: {
  query: string;
  signal?: AbortSignal;
}): Promise<AniListOutcome<MediaData>> {
  const search = query.trim();
  if (search.length < 2) return { status: 'ok', results: [] };

  const variables = {
    search,
    page: 1,
    perPage: 15,
    sort: 'TRENDING_DESC',
    type: 'ANIME',
    ...(adultIsHidden() ? { isAdult: false } : {}),
  };
  const key = `search:${JSON.stringify(variables)}`;
  const hit = readCache<MediaData>(key);

  if (hit) return { status: 'ok', results: hit };

  try {
    const data = await anilistQuery<{ Page?: { media?: MediaData[] } }>(SEARCH_QUERY, variables, signal);
    const results = data.Page?.media ?? [];

    writeCache(key, results);

    return { status: 'ok', results };
  } catch (error) {
    return toOutcome(error);
  }
}

/**
 * The header browse menus ("Anime of the Day", the manga rail).
 *
 * Mirrors the defaults of the server's getMediaForThisFormat: an anime list is
 * TV unless told otherwise, trending unless told otherwise.
 */
export async function getBrowseList(options: {
  type?: string;
  format?: string;
  sort?: string;
  status?: string;
  season?: string;
  seasonYear?: number;
  page?: number;
  perPage?: number;
  signal?: AbortSignal;
}): Promise<AniListOutcome<MediaData>> {
  const type = options.type || 'ANIME';
  const variables = {
    type,
    format: options.format ?? (type === 'ANIME' ? 'TV' : undefined),
    sort: options.sort ?? 'TRENDING_DESC',
    status: options.status,
    season: options.season,
    seasonYear: options.seasonYear,
    page: options.page ?? 1,
    perPage: options.perPage ?? 20,
    ...(adultIsHidden() ? { isAdult: false } : {}),
  };
  const key = `list:${JSON.stringify(variables)}`;
  const hit = readCache<MediaData>(key);

  if (hit) return { status: 'ok', results: hit };

  try {
    const data = await anilistQuery<{ Page?: { media?: MediaData[] } }>(LIST_QUERY, variables, options.signal);
    const results = data.Page?.media ?? [];

    writeCache(key, results);

    return { status: 'ok', results };
  } catch (error) {
    return toOutcome(error);
  }
}

/*
 * Home-page rows. These stay on the server route on purpose: app/page.tsx
 * renders the same rows server-side for crawlers, and the route already caches
 * them. They are not part of the search/browse fix.
 */
async function homeRequest(fn: string, options: Record<string, unknown>): Promise<any[]> {
  const params = new URLSearchParams({ fn });
  Object.entries(options).forEach(([key, value]) => { if (value !== undefined) params.set(key, String(value)); });
  try {
    const response = await fetch(`/api/anilist/medias?${params}`, { cache: 'no-store' });
    if (!response.ok) return [];
    return ((await response.json()) as { results?: unknown[] }).results || [];
  } catch { return []; }
}

// Adult titles are allowed everywhere and never isolated, so nothing is filtered
// here and `showAdultContent` is no longer forwarded to the API.
// eslint-disable-next-line import/no-anonymous-default-export
export default {
  getNewReleases: async (options: { type: string; format?: string; sort?: string; showAdultContent?: boolean; status?: string; page?: number; perPage?: number; accessToken?: string }) => homeRequest('getNewReleases', options),
  getReleasingThisWeek: async (options: { type: string; page?: number; showAdultContent?: boolean; accessToken?: string }) => homeRequest('getReleasingThisWeek', options),
  getReleasingByDaysRange: async (options: { type: string; days: 0 | 7 | 30; pageNumber?: number; perPage?: number; showAdultContent?: boolean; accessToken?: string }) => homeRequest('getReleasingByDaysRange', { ...options, page: options.pageNumber }),
  getTrendingMedia: async (options: { sort?: string; showAdultContent?: boolean; accessToken?: string }) => homeRequest('getTrendingMedia', options),
  getMediaForThisFormat: async (options: { type: string; format?: string; sort?: string; status?: string | string[]; pageNumber?: number; perPage?: number; showAdultContent?: boolean; accessToken?: string }) => homeRequest('getMediaForThisFormat', { ...options, page: options.pageNumber }),
  getSearchResults,
  getBrowseList,
};

export type { MediaData, AiringMediaResult, TrendingMediaResult };
