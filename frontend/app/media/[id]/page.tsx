import { MediaDataFullInfo } from "@/app/ts/interfaces/anilistMediaData";
import React from "react";
import styles from "./page.module.css";
import parse from "html-react-parser";
import ScoreRating from "@/app/components/DynamicAssets/ScoreRating";
import { headers } from "next/headers";
import { checkDeviceIsMobile } from "@/app/lib/checkMobileOrDesktop";
import { convertFromUnix } from "@/app/lib/formatDateUnix";
import PageHeading from "./components/PageHeading";
import { animeName, buildMediaCanonical, buildMediaDescription, buildMediaTitle } from "@/app/lib/seo/titles";
import { absoluteUrl } from "@/app/lib/seo/text";
import { anilistStartDateIso, buildMediaJsonLd } from "@/app/lib/seo/jsonld";
import JsonLd from "@/app/lib/seo/JsonLd";
import { loadCommentSummary } from "@/app/lib/seo/comments-jsonld";
import { notFound } from "next/navigation";
import { displayTitle } from "@/app/lib/titles";
import { originFromHeaders } from "@/app/lib/siteOrigin";
import { Suspense } from "react";
import EpisodesSection from "./components/EpisodesSection";
import CommentsSection from "@/app/components/CommentsSection";
import ExpandableText from "@/app/components/ExpandableText";
import SectionNav, { type SectionNavItem } from "./components/SectionNav";
import { fillLogoForAnime, readTitleLogo } from "@/app/lib/tmdb/fill";
import { tmdbConfigured } from "@/app/lib/tmdb/logos";
import { runInBackground } from "@/app/lib/background";
import { resolveMediaPage } from "@/app/lib/media/resolve";
import MediaExtrasMain from "./components/MediaExtras/Main";
import MediaExtrasAside from "./components/MediaExtras/Aside";

export const maxDuration = 60;

/*
 * This page renders from our own database.
 *
 * It used to render only if an AniList request succeeded, which is why a busy
 * minute showed "Not Found" for an anime that plainly exists, and why the tab
 * title flipped to "Not Found" and back. `resolveMediaPage` reads `anime` and
 * `episodes` first; AniList is only consulted for a title we have not imported
 * yet, and only its explicit "not found" is allowed to become a 404.
 *
 * The decorative sections (cast, related, reviews, similar, trailer, studio)
 * are fetched separately, inside Suspense, and are allowed to be absent.
 */

export async function generateMetadata({ params }: { params: { id: number } }) {
  const id = Number(params.id);
  const resolved = await resolveMediaPage(id);

  // Only a definite "this media does not exist" is a 404.
  if (resolved.kind === "missing") {
    return { title: "Not Found", robots: { index: false, follow: false } };
  }

  // We could not reach a verdict. That says nothing about the anime, so it must
  // not be labelled missing, and it must not be indexed as if it were real.
  if (resolved.kind === "unavailable") {
    return { title: "Anime temporarily unavailable", robots: { index: false, follow: true } };
  }

  const mediaData = resolved.media;
  const name = animeName(mediaData.title) || `Anime ${id}`;
  const title = buildMediaTitle({
    animeName: name,
    year: mediaData.seasonYear || mediaData.startDate?.year,
  });
  const description = buildMediaDescription({ description: mediaData.description, animeName: name });
  const canonical = buildMediaCanonical(id);
  const image = { url: absoluteUrl(`/og/${id}`), width: 1200, height: 630, alt: title };
  const keywords = [
    mediaData.title.romaji,
    mediaData.title.english,
    mediaData.title.native,
    `${mediaData.title.romaji} anime`,
    `${mediaData.title.romaji} episodes`,
    `${name} watch online`,
    "anime info",
  ].filter((keyword): keyword is string => typeof keyword === "string" && !!keyword.trim());

  return {
    title,
    description,
    keywords,
    alternates: { canonical },
    openGraph: {
      type: mediaData.format === "MOVIE" ? "video.movie" : "video.tv_show",
      title,
      description,
      url: canonical,
      siteName: "KumoriTV",
      images: [image],
    },
    twitter: { card: "summary_large_image", title, description, images: [image] },
    robots: { index: true, follow: true },
  };
}

export default async function MediaPage({
  params,
  searchParams,
}: {
  params: { id: number };
  searchParams: { lang?: string };
}) {
  const id = Number(params.id);
  const resolved = await resolveMediaPage(id);

  if (resolved.kind === "missing") {
    notFound();
    return null;
  }

  // AniList did not answer for a title we have not imported yet. That is a
  // "try again", never a "this does not exist": the error boundary offers the
  // retry instead of the 404 the old code invented here.
  if (resolved.kind === "unavailable") {
    throw new Error("Anime temporarily unavailable");
  }

  const mediaInfo = resolved.media as MediaDataFullInfo;
  // On the AniList fallback path the extras are already in hand: hand them to
  // the sections so they do not ask a second time.
  const preloadedExtras = resolved.kind === "anilist" ? mediaInfo : null;

  const requestHeaders = headers();
  const isOnMobileScreen = checkDeviceIsMobile(requestHeaders) || false;
  // The `origin` YouTube compares against the embedding page. Read from the
  // request so the server and the client render the same src.
  const pageOrigin = originFromHeaders(requestHeaders);

  // External episode providers are intentionally disabled until task 7a.
  const imdbMediaInfo = undefined;

  // Stylised title logo from our own database. Never blocks the page: a missing
  // column, a missing row or a Supabase hiccup all just mean "text title".
  const logoRow = await readTitleLogo(mediaInfo.id);
  const titleLogo = logoRow.logo;

  // Lazy fill: the first visit renders the text title immediately and the logo
  // is fetched after the response is sent.
  if (logoRow.pending && tmdbConfigured()) {
    runInBackground(() => fillLogoForAnime(mediaInfo.id), { label: "logo fill" });
  }

  // BANNER ARTWORK
  // Phones get the portrait cover (2:3), which fills a tall phone hero without
  // cutting faces away; from 768px up the wide banner keeps its old framing.
  // A media with no cover falls back to the banner everywhere, and one with no
  // banner uses the cover everywhere. A <picture> source switch means a phone
  // only downloads the cover.
  const coverImage = mediaInfo.coverImage?.extraLarge || mediaInfo.coverImage?.large || null;
  const bannerImage = mediaInfo.bannerImage || null;

  // Phones: the portrait cover, falling back to the banner.
  const phoneImage = coverImage || bannerImage;
  // Tablet and desktop: the wide banner, falling back to the cover.
  const wideImage = bannerImage || coverImage;

  const canonical = buildMediaCanonical(id);

  // Best effort: a failing or slow comments query just omits comment/commentCount.
  const commentSummary = await loadCommentSummary({ anilistId: mediaInfo.id });

  const structuredData = buildMediaJsonLd({
    id: mediaInfo.id,
    name: animeName(mediaInfo.title) || `Anime ${id}`,
    alternateNames: [mediaInfo.title.romaji, mediaInfo.title.native, mediaInfo.title.english],
    description: mediaInfo.description,
    imageUrl:
      (typeof mediaInfo.coverImage?.extraLarge === "string" && mediaInfo.coverImage.extraLarge) ||
      (typeof mediaInfo.bannerImage === "string" && mediaInfo.bannerImage) ||
      null,
    url: canonical,
    genres: mediaInfo.genres,
    format: mediaInfo.format,
    startDateISO: anilistStartDateIso(mediaInfo.startDate),
    episodes: mediaInfo.episodes,
    year: mediaInfo.seasonYear || mediaInfo.startDate?.year,
    idMal: (mediaInfo as { idMal?: number | null }).idMal ?? null,
    type: mediaInfo.type,
    comments: commentSummary,
  });

  const isManga = mediaInfo.type == "MANGA";
  const displayName = displayTitle(mediaInfo.title);

  // Jump bar: every section the page can render. SectionNav drops the ones that
  // are not in the DOM, which is how the cast/related/reviews/similar entries
  // stay honest when AniList has nothing to show.
  const jumpSections: SectionNavItem[] = [
    { id: "cast", label: "Cast" },
    isManga
      ? {
          id: "chapters",
          label: mediaInfo.chapters ? `Chapters (${mediaInfo.chapters})` : "Chapters",
        }
      : { id: "episodes", label: mediaInfo.episodes ? `Episodes (${mediaInfo.episodes})` : "Episodes" },
    { id: "related", label: "Related" },
    { id: "reviews", label: "Reviews" },
    { id: "comments", label: "Comments" },
    { id: "similar", label: "Similar" },
  ];

  return (
    <main id={styles.container}>
      <JsonLd data={structuredData} />
      {/* BANNER ARTWORK: portrait cover on phones, wide banner from 768px up */}
      {wideImage ? (
        <div id={styles.banner_background_container}>
          <picture>
            {phoneImage !== wideImage ? (
              <source media="(max-width: 767px)" srcSet={phoneImage!} />
            ) : null}

            {/* Purely decorative: the title is the real heading. */}
            <img src={wideImage} alt="" aria-hidden="true" decoding="async" />
          </picture>
        </div>
      ) : (
        <div id={styles.banner_background_container} />
      )}

      <div id={styles.media_info_container}>
        <PageHeading
          searchParams={searchParams}
          titleLogo={titleLogo}
          mediaInfo={{
            ...mediaInfo,
            title: {
              ...mediaInfo.title,
              userPreferred: displayName,
            },
          }}
        />

        <SectionNav items={jumpSections} />

        {/* The page body. The description/cast copy rule below is scoped to
            this region so it cannot reach into the episode list. */}
        <div id={styles.description_episodes_related_container}>
        <section id={styles.info_container}>
          <div id={styles.main_column}>
            {/* NEXT EPISODE */}
            {isOnMobileScreen == true &&
              mediaInfo.nextAiringEpisode &&
              mediaInfo.format != "MOVIE" && (
                <div id={styles.next_episode_container} className={styles.section}>
                  <h2 className={styles.heading_style}>NEXT EPISODE</h2>

                  <p>
                    <span>Episode {mediaInfo.nextAiringEpisode.episode}</span>{" "}
                    on{" "}
                    {convertFromUnix(mediaInfo.nextAiringEpisode.airingAt, {
                      month: "long",
                      year: "numeric",
                      hour: undefined,
                      minute: undefined,
                    })}
                  </p>
                </div>
              )}

            {/* DESCRIPTION */}
            <section
              id={styles.description_container}
              className={`${styles.section} ${styles.description_container}`}
            >
              <h2 id="description" className={styles.heading_style}>
                DESCRIPTION
              </h2>

              {mediaInfo.description && (
                <div className={styles.description_text}>
                  <ExpandableText id="media-description">
                    {parse(mediaInfo.description)}
                  </ExpandableText>
                </div>
              )}
            </section>

            {/* CAST - decorative, from AniList, absent if it is unavailable */}
            <Suspense fallback={null}>
              <MediaExtrasMain
                part="cast"
                anilistId={mediaInfo.id}
                mediaType={mediaInfo.type}
                title={displayName}
                isManga={isManga}
                preloaded={preloadedExtras}
              />
            </Suspense>

            {!isManga && (
              <section
                id="episodes"
                className={styles.section}
              >
                <Suspense fallback={<p>Episodes are being prepared. Check back soon.</p>}>
                  <EpisodesSection anilistId={id} format={mediaInfo.format} cover={coverImage} />
                </Suspense>
              </section>
            )}

            {/* CHAPTERS - ONLY FOR MANGAS */}
            <Suspense fallback={null}>
              <MediaExtrasMain
                part="chapters"
                anilistId={mediaInfo.id}
                mediaType={mediaInfo.type}
                title={displayName}
                isManga={isManga}
                preloaded={preloadedExtras}
              />
            </Suspense>

            {/* COMMENTS SECTION */}
            <section className={styles.section}>
              <h2 id="comments" className={styles.heading_style}>
                COMMENTS
              </h2>

              <CommentsSection
                mediaInfo={{
                  id: mediaInfo.id,
                  title: mediaInfo.title,
                  format: mediaInfo.format,
                }}
              />
            </section>

            {/* RELATED / REVIEWS / SIMILAR - decorative, from AniList */}
            <Suspense fallback={null}>
              <MediaExtrasMain
                part="related"
                anilistId={mediaInfo.id}
                mediaType={mediaInfo.type}
                title={displayName}
                isManga={isManga}
                preloaded={preloadedExtras}
              />
            </Suspense>
          </div>

          <aside id={styles.hype_container}>
            {/* NEXT EPISODE */}
            {isOnMobileScreen == false &&
              mediaInfo.nextAiringEpisode &&
              mediaInfo.format != "MOVIE" && (
                <div id={styles.next_episode_container}>
                  <h2 className={styles.heading_style}>NEXT EPISODE</h2>

                  <p>
                    <span>Episode {mediaInfo.nextAiringEpisode.episode}</span>{" "}
                    on{" "}
                    {convertFromUnix(mediaInfo.nextAiringEpisode.airingAt, {
                      month: "long",
                      year: "numeric",
                      hour: undefined,
                      minute: undefined,
                    })}
                  </p>
                </div>
              )}

            {/* SCORE */}
            {mediaInfo.averageScore && (
              <div id={styles.score_container}>
                <h2 className={styles.heading_style}>SCORE</h2>

                <ul>
                  {mediaInfo.averageScore && (
                    <li className="display_flex_row align_items_center">
                      <ScoreRating
                        ratingScore={mediaInfo.averageScore / 2 / 10}
                        source="anilist"
                      />

                      <span className={styles.score_value}>
                        {`(${mediaInfo.averageScore / 2 / 10}/5)`}
                      </span>
                    </li>
                  )}

                </ul>
              </div>
            )}

            {/* TRAILER + MORE INFO - decorative, from AniList */}
            <Suspense fallback={null}>
              <MediaExtrasAside
                anilistId={mediaInfo.id}
                title={displayName}
                pageOrigin={pageOrigin}
                endDate={mediaInfo.endDate ?? null}
                hasStartDate={!!mediaInfo.startDate}
                preloaded={preloadedExtras}
              />
            </Suspense>
          </aside>
        </section>
        </div>
      </div>
    </main>
  );
}
