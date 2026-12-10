import "server-only";

// The media page's decorative AniList data: cast, relations, recommendations,
// reviews, trailer, studio.
//
// None of it is needed for the page to be useful, correct or indexable, and none
// of it is stored: the full payload is 265-394 KB per title, which is tens of
// gigabytes across the catalogue. So it is fetched on demand, best effort, and
// a failure means the sections are simply absent.
//
// Two rules keep it from becoming the old problem again:
//   - only a successful answer is cached, so one blip cannot blank the sections
//     for hours (the old unstable_cache stored null for 3h);
//   - it never throws, so it can never take the page down with it.

import { cache } from "react";
import { unstable_cache } from "next/cache";
import { getMediaInfoResult } from "@/app/lib/anilist/medias.server";
import type { MediaDataFullInfo } from "@/app/ts/interfaces/anilistMediaData";

class ExtrasUnavailable extends Error {}

function cachedExtras(anilistId: number) {
  return unstable_cache(
    async () => {
      const result = await getMediaInfoResult({ id: anilistId });
      // Throwing keeps the failure out of the cache: the next view tries again.
      if (result.status !== "ok") throw new ExtrasUnavailable(result.status);

      return result.media;
    },
    ["anilist", "media-extras", String(anilistId)],
    { tags: ["anilist"], revalidate: 3600 },
  );
}

/**
 * Per-request cached, so the main column and the aside share one AniList call.
 * Null means "no extras this time", which is always renderable.
 */
export const loadMediaExtras = cache(
  async (anilistId: number): Promise<MediaDataFullInfo | null> => {
    if (!Number.isInteger(anilistId) || anilistId <= 0) return null;

    try {
      return await cachedExtras(anilistId)();
    } catch {
      return null;
    }
  },
);
