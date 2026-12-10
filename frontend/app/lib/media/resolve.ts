import "server-only";

// One verdict per request for /media/[id], shared by generateMetadata and the
// page itself.
//
// Sharing matters: those two used to make their own AniList calls with
// different error policies, so the tab could read "Not Found" while the body
// rendered the anime. Now they read the same answer, and the four outcomes are
// kept apart on purpose:
//
//   database    - our own row; no AniList call, cannot fail
//   anilist     - not imported yet, but AniList answered: render it
//   missing     - AniList says this media does not exist: a real 404
//   unavailable - nobody answered: a retry, never a 404

import { cache } from "react";
import { readMediaPageData } from "./page-data";
import { getMediaInfoResult } from "@/app/lib/anilist/medias.server";
import type { MediaDataFullInfo } from "@/app/ts/interfaces/anilistMediaData";

export type ResolvedMediaPage =
  | { kind: "database"; media: MediaDataFullInfo }
  | { kind: "anilist"; media: MediaDataFullInfo }
  | { kind: "missing" }
  | { kind: "unavailable"; reason: string };

export const resolveMediaPage = cache(async (id: number): Promise<ResolvedMediaPage> => {
  if (!Number.isInteger(id) || id <= 0) return { kind: "missing" };

  const fromDatabase = await readMediaPageData(id);
  if (fromDatabase) return { kind: "database", media: fromDatabase.media };

  // Not in our tables: either a title we have not imported yet, or an id that
  // does not exist. Only AniList can tell the two apart.
  const result = await getMediaInfoResult({ id });

  if (result.status === "ok") return { kind: "anilist", media: result.media };
  if (result.status === "not_found") return { kind: "missing" };

  return { kind: "unavailable", reason: result.status };
});
