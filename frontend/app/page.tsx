import styles from "./page.module.css";
import Link from "next/link";
import React from "react";
import HeroCarousel from "./components/HomePage/HeroCarouselHomePage";
import * as anilist from "./lib/anilist/medias.server";
import NavigationThroughMedias from "./components/HomePage/NavigationThroughMedias";
import parse from "html-react-parser";
import NewestMediaSection from "./components/HomePage/NewestMediaSection";
import MediaRankingSection from "./components/HomePage/MediaRankingSection";
import { AiringMediaResult, MediaData } from "./ts/interfaces/anilistMediaData";
import { Metadata } from "next";
import * as AddToPlaylistButton from "./components/Buttons/AddToFavourites";
import { checkDeviceIsMobile } from "./lib/checkMobileOrDesktop";
import { cookies, headers } from "next/headers";
import { readAnilistToken } from "./lib/anilist/tokenCookie";
import KeepWatchingSection from "./components/HomePage/KeepWatchingSection";
import { readTitleLogos } from "./lib/tmdb/fill";
import PopularMediaSection from "./components/HomePage/PopularMediaSection";
import JsonLd from "./lib/seo/JsonLd";
import { buildHomeJsonLd } from "./lib/seo/jsonld";
import { absoluteUrl } from "./lib/seo/text";
import { displayTitle } from "@/app/lib/titles";
import { isYoutubeTrailer } from "@/app/lib/youtube";
import { originFromHeaders } from "@/app/lib/siteOrigin";
import YoutubeTrailerFrame from "./components/Trailer/YoutubeTrailerFrame";
import AnimeTitle from "@/app/lib/titles/AnimeTitle";

export const metadata: Metadata = {
  title: { absolute: "KumoriTV - Watch Anime Online" },
  description:
    "Stream anime online free in HD on KumoriTV. Watch subbed and dubbed episodes, follow airing shows, build your watchlist and discover new series.",
  alternates: { canonical: absoluteUrl("/") },
  keywords: [
    "KumoriTV",
    "watch anime online",
    "anime streaming",
    "subbed anime",
    "dubbed anime",
    "airing anime",
    "anime episodes",
    "anime movies",
  ],
  openGraph: {
    type: "website",
    title: "KumoriTV - Watch Anime Online",
    description:
      "Stream anime online free in HD on KumoriTV. Watch subbed and dubbed episodes, follow airing shows, build your watchlist and discover new series.",
    url: absoluteUrl("/"),
    siteName: "KumoriTV",
    images: [{ url: "/og-image.png", width: 1200, height: 630, alt: "KumoriTV" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "KumoriTV - Watch Anime Online",
    description:
      "Stream anime online free in HD on KumoriTV. Watch subbed and dubbed episodes, follow airing shows and discover new series.",
    images: ["/og-image.png"],
  },
  robots: { index: true, follow: true },
};

export default async function Home() {
  const requestHeaders = headers();
  const isOnMobileScreen = checkDeviceIsMobile(requestHeaders);
  // Handed to the trailer embeds: YouTube needs an `origin` that matches the
  // page it is embedded in. Read from the request, never from `window`.
  const pageOrigin = originFromHeaders(requestHeaders);

  // JSON in the implicit flow, `v1.<iv>.<tag>.<ciphertext>` in the code flow.
  // JSON.parse threw on the second one and took the whole home page down for
  // every logged-in user; readAnilistToken reads both and never throws.
  const userAuthorization =
    readAnilistToken(cookies().get("access_token")?.value)?.accessToken ?? undefined;

  // section 3
  const listAnimesTrending = (await anilist.getMediaForThisFormat({
    type: "ANIME",
    accessToken: userAuthorization,
  })) as MediaData[];

  // section 1
  const listAnimesTrendingWithBackground = listAnimesTrending.filter(
    (item) => item.bannerImage
  );

  // The hero shows the stored TMDB wordmark when there is one. ONE batched read
  // for the whole list; the cron fills the column, nothing is fetched here.
  const titleLogos = await readTitleLogos(
    listAnimesTrendingWithBackground.map((item) => item.id)
  ).catch(() => ({}));

  // section 2
  const listAnimesReleasingByPopularity = await anilist
    .getNewReleases({
      type: "ANIME",
      showAdultContent: undefined,
      status: "RELEASING",
      page: 1,
      perPage: 12,
      accessToken: userAuthorization,
    })
    .then((res) => res as MediaData[]);

  // section 3
  const listMediasToBannerSection = await anilist
    .getMediaForThisFormat({
      type: "ANIME",
      sort: "SCORE_DESC",
      accessToken: userAuthorization,
    })
    .then((res) => res as MediaData[]);

  const randomIndexForBannerSection = listMediasToBannerSection.length
    ? Math.min(Math.floor(Math.random() * listMediasToBannerSection.length), listMediasToBannerSection.length - 1)
    : 0;
  const bannerMedia = listMediasToBannerSection[randomIndexForBannerSection];

  // section 4 data
  const listMediasReleasedToday = await anilist
    .getReleasingByDaysRange({
      type: "ANIME",
      days: 0,
      perPage: 11,
      accessToken: userAuthorization,
    })
    .then((res) =>
      (res as AiringMediaResult[])
        .sort((a, b) => a.media.popularity - b.media.popularity)
        .reverse()
    )
    .then((res) => res.map((item) => item.media));

  // ONE ItemList in Google's "summary page" carousel format: only @type,
  // position and url per ListItem, top trending/popular non-adult titles that are
  // already rendered on this page. No images, no names, no invented TVSeries.
  const itemListSources = [listAnimesTrending, listAnimesReleasingByPopularity];
  const homeItemUrls: string[] = [];
  const seenHomeIds = new Set<number>();

  for (const source of itemListSources) {
    for (const item of source || []) {
      if (!item || item.isAdult === true) continue;
      if (seenHomeIds.has(item.id)) continue;
      seenHomeIds.add(item.id);
      homeItemUrls.push(absoluteUrl(`/media/${item.id}`));
      if (homeItemUrls.length >= 10) break;
    }

    if (homeItemUrls.length >= 10) break;
  }

  const homeJsonLd = buildHomeJsonLd({
    items: homeItemUrls.map((url) => ({ url })),
  });

  return (
    <main id={styles.container} className={styles.main}>
      <JsonLd data={homeJsonLd} />
      {/* HERO */}
      <HeroCarousel
        animesList={listAnimesTrendingWithBackground}
        isOnMobileScreen={isOnMobileScreen || false}
        titleLogos={titleLogos}
      />

      {/* Keep Watching  */}
      <KeepWatchingSection />

      {/* POPULAR MEDIA SECTION*/}
      <PopularMediaSection animesList={listAnimesReleasingByPopularity} />

      {/* SECTION => SHOWS MEDIA RELEASED BY A SELECTED TIME (today, 7 days, 30 days)  */}
      <section className={styles.medias_sections_container}>
        <NavigationThroughMedias
          headingTitle={"Latest Releases"}
          route={"#"}
          sortBy="RELEASE"
          isFetchByDateButtonsOnScreen
          isResultsSortedByTrending
        />
      </section>

      {/* SECTION => Media Banner With Trailer Embeded  */}
      {bannerMedia && <section
        id={styles.media_banner_container}
        style={{
          background: `linear-gradient(rgba(0, 0, 0, 0.35), rgba(0, 0, 0, 0.35)), url(${bannerMedia.bannerImage})`,
        }}
      >
        <div>
          <div id={styles.media_info}>
            {bannerMedia && (
              <h3>
                <Link
                  href={`/media/${bannerMedia.id}`}
                >
                  <AnimeTitle titles={bannerMedia.title} />
                </Link>
              </h3>
            )}

            {bannerMedia
              ?.description && (
              <span>
                {parse(
                  bannerMedia.description.replace(
                    new RegExp(`<br[^>]*>|<\/br>`, "gi"),
                    " "
                  )
                )}
              </span>
            )}

            <div className={styles.item_buttons}>
              <Link
                href={`/media/${bannerMedia.id}`}
              >
                WATCH NOW
              </Link>

              <AddToPlaylistButton.Button
                mediaInfo={
                  bannerMedia
                }
              />
            </div>
          </div>

          <div id={styles.player_button_container}>
            {isYoutubeTrailer(bannerMedia.trailer) && (
              <YoutubeTrailerFrame
                className="yt_embed_video"
                trailer={bannerMedia.trailer}
                origin={pageOrigin}
                controls={false}
                title={displayTitle(bannerMedia.title) + " Trailer"}
              />
            )}
          </div>
        </div>
      </section>}

      {/* SECTION => SHOWS MEDIAS SORTED BY FAVOURITES */}
      <section
        className={`${styles.medias_sections_container} ${styles.dark_background}`}
      >
        <NavigationThroughMedias
          headingTitle={"All Time Favorites"}
          route={"#"}
          sortBy={"FAVOURITES_DESC"}
          onDarkBackground
        />
      </section>

      {/* SECTION => SHOWS MEDIAS SORTED BY LATEST UPDATES ON ANILIST */}
      <section className={`${styles.medias_sections_container}`}>
        <NavigationThroughMedias
          headingTitle={"Show Me Something New"}
          route={"#"}
          sortBy={"UPDATED_AT_DESC"}
          isLayoutInverted
        />
      </section>

      {/* RANKING and NEWEST SECTION */}
      <section className={styles.background}>
        {/* SECTION => MANGAS SORTED BY FAVOURITES */}
        <section
          className={`${styles.medias_sections_container} ${styles.transparent_background}`}
        >
          <NavigationThroughMedias
            headingTitle={"Best Rated Mangas"}
            route={"#"}
            mediaFormat="MANGA"
            sortBy={"FAVOURITES_DESC"}
            onDarkBackground
          />
        </section>

        <div id={styles.media_ranks_container}>
          {/* RANKING CONTAINER */}
          <MediaRankingSection initialAnimesList={listAnimesTrending} />

          {/* NEWEST CONTAINER*/}
          <NewestMediaSection initialAnimesList={listMediasReleasedToday} />
        </div>
      </section>
    </main>
  );
}
