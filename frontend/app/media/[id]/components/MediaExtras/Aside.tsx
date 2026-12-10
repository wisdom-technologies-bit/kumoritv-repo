import React from "react";
import styles from "../../page.module.css";
import { getMediaReleaseDate } from "@/app/lib/formatDateUnix";
import { isYoutubeTrailer } from "@/app/lib/youtube";
import YoutubeTrailerFrame from "@/app/components/Trailer/YoutubeTrailerFrame";
import { loadMediaExtras } from "@/app/lib/media/extras";
import type { MediaDataFullInfo } from "@/app/ts/interfaces/anilistMediaData";

/**
 * The right-hand extras: the trailer and the "more info" rows that only AniList
 * knows (studio, trending, favourites, hashtag).
 *
 * The end date is passed in from the page, which reads it from our own episode
 * air dates, so that row survives an AniList outage. Everything else is allowed
 * to be absent.
 */
export default async function MediaExtrasAside({
  anilistId,
  title,
  pageOrigin,
  endDate,
  hasStartDate,
  preloaded,
}: {
  anilistId: number;
  title: string;
  pageOrigin: string;
  endDate: { year: number | null; month?: number | null; day?: number | null } | null;
  hasStartDate: boolean;
  preloaded?: MediaDataFullInfo | null;
}) {
  const extras = preloaded ?? (await loadMediaExtras(anilistId));

  const studio = extras?.studios?.edges?.[0]?.node?.name ?? null;
  const trending = extras?.trending ?? 0;
  const favourites = extras?.favourites ?? 0;
  const hashtag = extras?.hashtag ?? null;
  const trailer = extras?.trailer ?? null;

  const hasMoreInfo = !!endDate?.year || !!studio || !!trending || !!favourites || !!hashtag;

  return (
    <>
      {isYoutubeTrailer(trailer) && (
        <div id={styles.yt_video_container}>
          <h2 className={styles.heading_style}>TRAILER</h2>
          <YoutubeTrailerFrame
            className="yt_embed_video"
            trailer={trailer}
            origin={pageOrigin}
            title={title + " Trailer"}
          />
        </div>
      )}

      {hasMoreInfo && (
        <div id={styles.more_info_container}>
          <h2 className={styles.heading_style}>MORE INFO</h2>

          <ul>
            {endDate?.year && (
              <li>
                <p>
                  Ended in
                  <span>{getMediaReleaseDate(hasStartDate ? (endDate as any) : undefined)}</span>
                </p>
              </li>
            )}

            {studio && (
              <li>
                <p>
                  Main Studio <span className={styles.color_brand}>{studio}</span>
                </p>
              </li>
            )}

            {trending != 0 && (
              <li>
                <p>
                  Trending Level <span className={styles.color_brand}>{trending}</span>
                </p>
              </li>
            )}

            {favourites && (
              <li>
                <p>
                  Favorited by{" "}
                  <span>
                    <span className={styles.color_brand}>{favourites.toLocaleString("en-US")}</span>{" "}
                    {favourites == 1 ? "User" : "Users"}
                  </span>
                </p>
              </li>
            )}

            {hashtag && (
              <li>
                <p>
                  Hashtag <span className={styles.color_brand}>{hashtag.toUpperCase()}</span>
                </p>
              </li>
            )}
          </ul>
        </div>
      )}
    </>
  );
}
