"use client";

// A thrown error renders a page with a way out, never the bare
// "An error occurred in the Server Components render" message.
//
// This page used to have no boundary at all, so a rate limit thrown while
// streaming surfaced as that digest line. Now the retry is one tap away, and
// the title above it says what happened instead of nothing.

import { useEffect } from "react";
import styles from "./error.module.css";

export default function MediaError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Keep the console useful without dumping the whole stack into the UI.
    console.error("media page error", error?.message);
  }, [error]);

  return (
    <main className={styles.page}>
      <div className={styles.box} role="alert">
        <h1 className={styles.title}>This page did not load</h1>
        <p className={styles.text}>
          The anime data could not be fetched this time. It is usually a busy minute on
          AniList, and trying again fixes it.
        </p>
        <button type="button" className={styles.action} onClick={reset} data-media-retry="true">
          Try again
        </button>
      </div>
    </main>
  );
}
