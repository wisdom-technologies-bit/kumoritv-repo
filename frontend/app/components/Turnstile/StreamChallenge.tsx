"use client";

// The Cloudflare Turnstile widget for the watch page.
//
// `appearance: "interaction-only"` is the whole point: a real viewer sees
// nothing at all unless Cloudflare decides it wants a challenge, in which case a
// small checkbox appears where this component is mounted. That keeps the gate
// invisible for people and expensive for scripts.
//
// The token is single use, so `getToken()` resets the widget and waits for a new
// one. Every failure path resolves `null` rather than throwing: a challenge we
// cannot complete must surface as the server's own refusal, not as a crash in
// the player.

import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import {
  streamChallengeConfigured,
  turnstileSiteKey,
} from "@/app/lib/turnstile/token";

type TurnstileApi = {
  render: (element: HTMLElement, options: Record<string, unknown>) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_ID = "cf-turnstile-script";
const SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const TOKEN_TIMEOUT_MS = 8_000;

let loading: Promise<TurnstileApi | null> | null = null;

function loadTurnstile(): Promise<TurnstileApi | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (loading) return loading;

  loading = new Promise<TurnstileApi | null>((resolve) => {
    const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    const script = existing ?? document.createElement("script");
    const settle = () => resolve(window.turnstile ?? null);

    script.addEventListener("load", settle, { once: true });
    script.addEventListener("error", () => resolve(null), { once: true });

    if (!existing) {
      script.id = SCRIPT_ID;
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
  });

  return loading;
}

export type StreamChallenge = {
  containerRef: RefObject<HTMLDivElement>;
  /** A fresh token, or null when the widget is off or could not answer. */
  getToken: () => Promise<string | null>;
  enabled: boolean;
};

/**
 * @param enabled the server decides: it is true only when the route would
 * actually check a token (TURNSTILE_ENFORCE plus a secret) and this build has a
 * site key. Off is the default, so nothing loads for anyone else.
 */
export function useStreamChallenge(enabled: boolean): StreamChallenge {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetRef = useRef<string | null>(null);
  const pendingRef = useRef<((token: string | null) => void) | null>(null);
  const active = enabled && streamChallengeConfigured();

  const settle = useCallback((token: string | null) => {
    const resolve = pendingRef.current;
    pendingRef.current = null;
    resolve?.(token);
  }, []);

  useEffect(() => {
    if (!active) return;

    let cancelled = false;

    void loadTurnstile().then((api) => {
      if (cancelled || !api || !containerRef.current || widgetRef.current) return;

      widgetRef.current = api.render(containerRef.current, {
        sitekey: turnstileSiteKey(),
        size: "flexible",
        appearance: "interaction-only",
        retry: "auto",
        callback: (token: string) => settle(token),
        "error-callback": () => settle(null),
        "expired-callback": () => settle(null),
        "timeout-callback": () => settle(null),
      });
    });

    return () => {
      cancelled = true;
    };
  }, [active, settle]);

  const getToken = useCallback(async (): Promise<string | null> => {
    if (!active) return null;

    const api = await loadTurnstile();
    if (!api || !widgetRef.current) return null;

    return new Promise<string | null>((resolve) => {
      pendingRef.current = resolve;
      // A used or expired token cannot be replayed, so ask for a new one.
      api.reset(widgetRef.current as string);
      setTimeout(() => {
        if (pendingRef.current === resolve) settle(null);
      }, TOKEN_TIMEOUT_MS);
    });
  }, [active, settle]);

  return { containerRef, getToken, enabled: active };
}
