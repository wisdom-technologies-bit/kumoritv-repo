"use client";
import React, { useEffect, useState } from "react";
import styles from "./component.module.css";
import * as MediaInfoExpanded from "@/app/components/MediaCards/MediaInfoExpandedWithCover";
import Link from "next/link";
import anilist from "@/app/api/anilist/anilistMedias";
import { MediaData } from "@/app/ts/interfaces/anilistMediaData";
import * as MediaCard from "@/app/components/MediaCards/MediaCard";
import LoadingSvg from "@/public/assets/ripple-1s-200px.svg";
import ErrorPlaceholder from "../ErrorPlaceholder";
import { displayTitle } from "@/app/lib/titles";

function MangaNavListHover() {
  const [mangaList, setMangaList] = useState<MediaData[] | null>([]);

  useEffect(() => {
    fetchTrendingMangasList();
  }, []);

  // Same browser-side read as the anime menu: no shared server budget, and a
  // failure shows the placeholder rather than an empty rail.
  const fetchTrendingMangasList = async () => {
    const outcome = await anilist.getBrowseList({
      type: "MANGA",
      format: "MANGA",
      sort: "TRENDING_DESC",
    });

    setMangaList(outcome.status === "ok" ? (outcome.results as MediaData[]) : null);
  };

  if (!mangaList) {
    return <ErrorPlaceholder />;
  }

  return (
    <ul id={styles.manga_header_nav_container}>
      <li>
        <div id={styles.topics_container}>
          <ul>
            <li>
              <Link href={`/search?type=manga&sort=trending_desc`}>
                Trending
              </Link>
            </li>
            <li>
              <Link href={`/search?type=manga&sort=releases_desc`}>
                Lastest Releases
              </Link>
            </li>
            <li>
              <Link href={`/search?type=manga&genre=[shounen]`}>Shounen</Link>
            </li>
            <li>
              <Link href={`/search?type=manga&genre=[drama]`}>
                Genre: Drama
              </Link>
            </li>
            <li>
              <Link href={`/search?type=manga&genre=[slice-of-life]`}>
                Genre: Slice of Life
              </Link>
            </li>
            <li>
              <Link href={`/search?type=manga&genre=[comedy]`}>
                Genre: Comedy
              </Link>
            </li>
            <li>
              <Link href={`/search?type=manga&sort=score_desc`}>
                Highest Rated
              </Link>
            </li>
          </ul>
        </div>

        <div id={styles.manga_card_container}>
          <h5>Manga of the Day</h5>

          {mangaList.length > 0 ? (
            <MediaInfoExpanded.Container mediaInfo={mangaList[0]}>
              <MediaInfoExpanded.Description
                description={mangaList[0].description}
              />

              <MediaInfoExpanded.Buttons
                media={mangaList[0]}
                mediaFormat={mangaList[0].format}
                mediaId={mangaList[0].id}
              />
            </MediaInfoExpanded.Container>
          ) : (
            <LoadingSvg />
          )}
        </div>

        <div id={styles.list_picked_container}>
          <h5>Picked for you</h5>

          {mangaList.length > 0 ? (
            <ul>
              {mangaList?.slice(1, 6).map((media) => (
                <li key={media.id}>
                  <MediaCard.Container>
                    <MediaCard.MediaImgLink
                      mediaInfo={media}
                      mediaId={media.id}
                      title={displayTitle(media.title)}formatOrType={media.format}
                      url={media.coverImage.large}
                      hideOptionsButton
                    />

                    <MediaCard.SmallTag
                      seasonYear={media.seasonYear}
                      tags={media.genres[0]}
                    />

                    <MediaCard.LinkTitle
                      title={displayTitle(media.title)}id={media.id}
                    />
                  </MediaCard.Container>
                </li>
              ))}
            </ul>
          ) : (
            <LoadingSvg />
          )}
        </div>
      </li>
    </ul>
  );
}

export default MangaNavListHover;
