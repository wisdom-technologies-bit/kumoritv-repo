import React from "react";
import { cookies } from "next/headers";
import * as anilistMedias from "@/app/lib/anilist/medias.server";
import styles from "../../footerComponent.module.css";
import Link from "next/link";
import AnimeTitle from "@/app/lib/titles/AnimeTitle";
import { readAnilistToken } from "@/app/lib/anilist/tokenCookie";

async function AiringThisWeek() {
  // Same cookie, two formats: JSON in the implicit flow and an encrypted `v1.`
  // value in the code flow. JSON.parse threw on the second and took the footer
  // down with it.
  const userAuthorization =
    readAnilistToken(cookies().get("access_token")?.value)?.accessToken ?? undefined;

  const animesReleasingList = await anilistMedias.getReleasingThisWeek({
    type: "ANIME",
    accessToken: userAuthorization,
  });

  return (
    <div className={styles.list_container}>
      <h5>Airing This Week</h5>

      <ul className={`${styles.grid_template} display_grid`}>
        {animesReleasingList.length > 0 ? (
          animesReleasingList.slice(0, 10).map((media, key) => (
            <li key={key}>
              <Link href={`/media/${media.id}`}>
                <AnimeTitle titles={media.title} />
              </Link>
            </li>
          ))
        ) : (
          <li>No Results</li>
        )}
      </ul>
    </div>
  );
}

export default AiringThisWeek;
