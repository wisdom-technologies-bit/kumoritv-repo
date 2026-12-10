import React from "react";
import styles from "../../page.module.css";
import * as MediaCard from "@/app/components/MediaCards/MediaCard";
import MangaChaptersContainer from "../MangaChaptersContainer";
import MediaRelatedContainer from "../MediaRelatedContainer";
import Reviews from "../Reviews";
import CastRow from "../CastCard";
import { displayTitle } from "@/app/lib/titles";
import { readShowAdultContent } from "@/app/lib/anilist/adult-content";
import { loadMediaExtras } from "@/app/lib/media/extras";
import type { MediaDataFullInfo } from "@/app/ts/interfaces/anilistMediaData";

/**
 * The decorative half of the media page: cast, the chapter list for a manga,
 * related titles, reviews and recommendations.
 *
 * Three insertion points, because the page keeps its old section order around
 * the episode list and the comments: `cast`, `chapters`, `related` (which
 * carries related + reviews + similar). All three read the same per-request
 * cached AniList answer, so the split costs one call, not three.
 *
 * Rendered inside Suspense. When AniList is unavailable every part renders
 * nothing, which is why none of these sections can break the page any more.
 */
export default async function MediaExtrasMain({
  part,
  anilistId,
  mediaType,
  title,
  isManga,
  preloaded,
}: {
  part: "cast" | "chapters" | "related";
  anilistId: number;
  mediaType: string;
  title: string;
  isManga: boolean;
  /** Already fetched by the caller (the AniList fallback path). */
  preloaded?: MediaDataFullInfo | null;
}) {
  if (part === "chapters" && !isManga) return null;

  const extras = preloaded ?? (await loadMediaExtras(anilistId));
  if (!extras) return null;

  if (part === "chapters") {
    return (
      <section className={styles.section}>
        <h2 id="chapters" className={styles.heading_style}>
          CHAPTERS
        </h2>

        <MangaChaptersContainer
          mediaInfo={extras}
          chaptersReadOnAnilist={extras.mediaListEntry?.progress || undefined}
        />
      </section>
    );
  }

  if (part === "cast") {
    const characters = extras.characters?.edges || [];
    if (!characters.length) return null;

    return (
      <section id={styles.cast_container} className={`${styles.section} ${styles.cast_container}`}>
        <h2 id="cast" className={styles.heading_style}>
          CAST
        </h2>

        {/* FRONT = CHARACTER, BACK = VOICE ACTOR (TAP OR HOVER TO FLIP) */}
        <div>
          <CastRow
            mediaType={mediaType}
            members={characters.map((character: any) => ({
              characterName: character.node.name.full,
              characterImage: character.node.image.large,
              voiceActorName: character.voiceActorRoles?.[0]?.voiceActor?.name?.full ?? null,
              voiceActorImage: character.voiceActorRoles?.[0]?.voiceActor?.image?.large ?? null,
            }))}
          />
        </div>
      </section>
    );
  }

  const showAdultContent = await readShowAdultContent();

  const relatedNodes = (extras.relations?.nodes || []).filter(
    (item: any) => showAdultContent || item?.isAdult !== true,
  );
  const recommendationEdges = (extras.recommendations?.edges || []).filter(
    (edge: any) => showAdultContent || edge?.node?.mediaRecommendation?.isAdult !== true,
  );
  const reviews = extras.reviews?.nodes || [];

  return (
    <>
      {/* RELATED TO THIS MEDIA */}
      {relatedNodes[0] && (
        <section className={`${styles.section} ${styles.related_container}`}>
          <div className="display_flex_row space_beetween align_items_center display_wrap">
            <h2 id="related" className={styles.heading_style}>
              RELATED TO {title.toUpperCase()}
            </h2>
          </div>

          <ul>
            <MediaRelatedContainer mediaList={relatedNodes} />
          </ul>
        </section>
      )}

      {/* REVIEWS SECTION */}
      {reviews.length > 0 && (
        <div id="reviews" className={styles.section}>
          <Reviews reviews={reviews} />
        </div>
      )}

      {/* RECOMMENDATIONS ACCORDING TO THIS MEDIA */}
      {recommendationEdges[0] && (
        <section className={`${styles.section} ${styles.similar_container}`}>
          <h2 id="similar" className={styles.heading_style}>
            SIMILAR {mediaType.toUpperCase()}S YOU MAY LIKE
          </h2>

          <ul>
            {recommendationEdges.slice(0, 12).map((media: any, key: number) => (
              <li key={key}>
                <MediaCard.Container positionIndex={key + 1} onDarkMode>
                  <MediaCard.MediaImgLink
                    mediaInfo={media.node.mediaRecommendation}
                    mediaId={media.node.mediaRecommendation?.id}
                    title={displayTitle(media.node.mediaRecommendation?.title)}
                    formatOrType={media.node.mediaRecommendation?.format}
                    url={media.node.mediaRecommendation?.coverImage.large}
                  />

                  <MediaCard.SmallTag
                    seasonYear={media.node.mediaRecommendation?.seasonYear}
                    tags={media.node.mediaRecommendation?.genres[0]}
                  />

                  <MediaCard.LinkTitle
                    title={displayTitle(media.node.mediaRecommendation?.title)}
                    id={media.node.mediaRecommendation?.id}
                  />
                </MediaCard.Container>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
