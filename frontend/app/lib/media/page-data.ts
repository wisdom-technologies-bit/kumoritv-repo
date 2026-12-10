import "server-only";

// The media page's own data, read from our database instead of AniList.
//
// Why this exists: /media/[id] used to render only if an AniList request
// succeeded, so a rate limit or a slow reply reached the viewer as
// "Not Found" (and briefly as a "Not Found" tab title). Everything the page
// actually needs is already in `public.anime` and `public.episodes`, written by
// the import pipeline: title, description, cover, banner, format, status,
// season, episode count, duration, genres, score.
//
// Reading it here means a page view costs one primary-key lookup, makes zero
// AniList calls, and cannot fail because AniList is busy. The decorative
// extras (cast, relations, recommendations, reviews, trailer, studio) are
// fetched separately and are allowed to be missing.
//
// Deliberately NOT stored: the full AniList payload. It is 265-394 KB per
// title (dominated by review bodies and streamingEpisodes), which is tens of
// gigabytes across the catalogue for decoration nobody indexes.

import { createClient } from "@/app/lib/supabase/server";
import type { MediaDataFullInfo } from "@/app/ts/interfaces/anilistMediaData";

type AnimeRow = {
  anilist_id: number;
  mal_id: number | null;
  title: string | null;
  title_romaji: string | null;
  title_english: string | null;
  title_native: string | null;
  description: string | null;
  cover_url: string | null;
  banner_url: string | null;
  format: string | null;
  status: string | null;
  season: string | null;
  season_year: number | null;
  total_episodes: number | null;
  duration: number | null;
  genres: string[] | null;
  score: number | null;
  is_adult: boolean | null;
};

type EpisodeDateRow = { episode_number: number; air_date: string | null };

export type MediaPageData = {
  /** Shaped like an AniList Media so every existing component keeps working. */
  media: MediaDataFullInfo;
  /** True when the extras are missing and must be fetched separately. */
  needsExtras: boolean;
};

const COLUMNS =
  "anilist_id, mal_id, title, title_romaji, title_english, title_native, description, cover_url, banner_url, format, status, season, season_year, total_episodes, duration, genres, score, is_adult";

/** `2024-04-07` -> `{ year: 2024, month: 4, day: 7 }` (AniList's shape). */
function fuzzyDate(value: string | null | undefined) {
  if (!value) return { year: null, month: null, day: null };

  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return { year: null, month: null, day: null };

  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Reads one anime for /media/[id].
 *
 * Returns null only when the row is genuinely absent, which means "not imported
 * yet", never "the anime does not exist". The caller decides what to do about
 * that; it must not turn a missing row into a 404 on its own.
 */
export async function readMediaPageData(anilistId: number): Promise<MediaPageData | null> {
  if (!Number.isInteger(anilistId) || anilistId <= 0) return null;

  const db: any = createClient();
  if (!db) return null;

  let row: AnimeRow | null = null;

  try {
    const { data } = await db.from("anime").select(COLUMNS).eq("anilist_id", anilistId).maybeSingle();
    row = (data as AnimeRow) || null;
  } catch {
    return null;
  }

  if (!row) return null;

  // Episode air dates give the page its start date, end date and, for a show
  // still airing, its next episode. Two small columns, one indexed read: no
  // extra storage, and the page stays correct after every episode sync.
  let episodeDates: EpisodeDateRow[] = [];

  try {
    const { data } = await db
      .from("episodes")
      .select("episode_number, air_date")
      .eq("anilist_id", anilistId)
      .order("episode_number");
    episodeDates = Array.isArray(data) ? (data as EpisodeDateRow[]) : [];
  } catch {
    episodeDates = [];
  }

  return buildMediaPageData(row, episodeDates, todayIso());
}

/**
 * The row -> page mapping, kept pure so it can be tested without a database.
 *
 * `today` is an ISO date (`YYYY-MM-DD`); anything after it counts as upcoming.
 */
export function buildMediaPageData(
  row: AnimeRow,
  episodeDates: EpisodeDateRow[],
  today: string,
): MediaPageData {
  const dated = episodeDates.filter((episode) => !!episode.air_date);
  const firstAirDate = dated[0]?.air_date ?? null;
  const lastAirDate = dated[dated.length - 1]?.air_date ?? null;

  const startDate = firstAirDate
    ? fuzzyDate(firstAirDate)
    : { year: row.season_year, month: null, day: null };
  // Always an object: the facts strip reads `endDate.year` once startDate exists.
  const endDate = fuzzyDate(lastAirDate);

  // Only while the show is still airing, and only from a real date, so a
  // finished title never advertises a next episode.
  const airingNow = (row.status || "").toUpperCase() === "RELEASING";
  const upcoming = airingNow
    ? dated.find((episode) => (episode.air_date || "") > today)
    : undefined;
  const nextAiringEpisode = upcoming
    ? {
        id: 0,
        episode: upcoming.episode_number,
        // Midnight UTC on the air date. The page only prints the day.
        airingAt: Math.floor(Date.parse(`${upcoming.air_date}T00:00:00Z`) / 1000),
      }
    : null;

  const cover = row.cover_url || null;
  const title = {
    romaji: row.title_romaji || row.title || null,
    english: row.title_english || null,
    native: row.title_native || null,
    userPreferred:
      row.title_english || row.title_romaji || row.title || row.title_native || null,
  };

  const media = {
    id: row.anilist_id,
    idMal: row.mal_id ?? null,
    type: "ANIME",
    title,
    description: row.description || null,
    coverImage: { extraLarge: cover, large: cover, medium: cover, color: null },
    bannerImage: row.banner_url || null,
    format: row.format || null,
    status: row.status || null,
    season: row.season || null,
    seasonYear: row.season_year ?? null,
    episodes: row.total_episodes ?? null,
    duration: row.duration ?? null,
    genres: Array.isArray(row.genres) ? row.genres : [],
    averageScore: row.score ?? null,
    isAdult: !!row.is_adult,
    startDate,
    endDate,
    nextAiringEpisode,
    // Filled by the extras fetch, never by this table. Declared as empty so a
    // component reading them without a guard renders nothing instead of crashing.
    chapters: null,
    volumes: null,
    source: null,
    hashtag: null,
    trending: 0,
    favourites: 0,
    popularity: 0,
    studios: { edges: [] },
    trailer: null,
    characters: { edges: [] },
    relations: { nodes: [] },
    recommendations: { edges: [] },
    reviews: { nodes: [] },
  } as unknown as MediaDataFullInfo;

  return { media, needsExtras: true };
}
