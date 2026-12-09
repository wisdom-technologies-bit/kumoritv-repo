"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ANI_PROVIDER } from "@/app/lib/ani/constants";
import { useStreamChallenge } from "@/app/components/Turnstile/StreamChallenge";
import { challengeHeaders } from "@/app/lib/turnstile/token";

// The UI only ever talks about SERVER names. `provider` stays internal (it is
// never rendered); it is what the route uses to exclude a dead source.
type Server = {
  id: string;
  label?: string;
  active?: boolean;
  healthy?: boolean;
};
type WatchData = {
  servers?: Server[];
  provider?: string;
  server?: string;
  serverId?: string;
  hasBackup?: boolean;
  stream?: any;
  source?: any;
  subtitles?: any[];
  hardsub?: boolean;
  thumbnails?: any;
  availableAudio?: string[] | { sub?: boolean; dub?: boolean };
  /** Set only when the adult provider answered. */
  adult?: boolean;
  variant?: "censored" | "uncensored";
  adultTitle?: string;
  quality?: string;
};
type LoadOptions = {
  provider?: string | null;
  server?: string | null;
  exclude?: string[];
  /** Force a fresh upstream resolve (`refresh=1`): bypasses both caches. */
  refresh?: boolean;
  /** Adult titles only: the censored/uncensored choice the viewer made. */
  variant?: string | null;
};
type State = {
  audio: "sub" | "dub";
  servers: Server[];
  activeServerId: string;
  selectedServer: string;
  hasBackup: boolean;
  activeProvider: string;
  availableAudio: { sub?: boolean; dub?: boolean };
  status: "loading" | "ready" | "error";
  errorMessage: string;
  tried: string[];
  hardsub: boolean;
  subtitles: any[];
  thumbnails?: any;
  data: WatchData | null;
  subtitleLanguage: string;
  offset: number;
  /** Adult titles only; empty for every other anime. */
  adultVariants: string[];
  variant: string | null;
  chooseVariant: (value: string) => void;
  setAudio: (audio: "sub" | "dub") => void;
  selectServer: (id: string) => void;
  backupServer: () => void;
  tryNextServer: (reason?: string) => void;
  retry: () => void;
  failover: (reason?: string) => void;
  setSubtitleLanguage: (value: string) => void;
  setOffset: (value: number) => void;
};
const Context = createContext<State | null>(null);

/**
 * The censored/uncensored choice is per episode, not per title: the same anime
 * can be mapped censored for one episode and uncensored for another.
 */
function variantPrefKey(anilistId: number, episode: number, audio: string) {
  return "kumori_variant_v1:" + anilistId + ":" + episode + ":" + audio;
}

function readVariantPref(anilistId: number, episode: number, audio: string) {
  try {
    const value = localStorage.getItem(variantPrefKey(anilistId, episode, audio));
    return value === "censored" || value === "uncensored" ? value : null;
  } catch {
    return null;
  }
}

function writeVariantPref(
  anilistId: number,
  episode: number,
  audio: string,
  value: string,
) {
  try {
    localStorage.setItem(variantPrefKey(anilistId, episode, audio), value);
  } catch {}
}

type ServerPref = { server: string; provider: string };

const prefKey = (anilistId: number, audio: string) =>
  `kumori_server_pref_v1:${anilistId}:${audio}`;

/** Stored as { server label, internal provider key }; older plain values reset. */
export function readServerPref(
  anilistId: number,
  audio: string,
): ServerPref | null {
  try {
    const raw = localStorage.getItem(prefKey(anilistId, audio));
    if (!raw || raw === "auto") return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const server = typeof parsed.server === "string" ? parsed.server : "";
    const provider = typeof parsed.provider === "string" ? parsed.provider : "";
    return server || provider ? { server, provider } : null;
  } catch {
    return null;
  }
}

export function writeServerPref(
  anilistId: number,
  audio: string,
  value: ServerPref | null,
) {
  try {
    const key = prefKey(anilistId, audio);
    if (!value) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function WatchState({
  anilistId,
  episode,
  initialAudio,
  initialSubtitleLanguage,
  challengeRequired = false,
  children,
}: {
  anilistId: number;
  episode: number;
  initialAudio: "sub" | "dub";
  initialSubtitleLanguage: string;
  /** The server sets this when it will actually check a Turnstile token. */
  challengeRequired?: boolean;
  children: React.ReactNode;
}) {
  const [audio, setAudio] = useState(initialAudio);
  const [data, setData] = useState<WatchData | null>(null);
  const [status, setStatus] = useState<State["status"]>("loading");
  const [errorMessage, setErrorMessage] = useState("");
  const [tried, setTried] = useState<string[]>([]);
  const [selectedServer, setSelectedServer] = useState("");
  const [subtitleLanguage, setSubtitleLanguageState] = useState(
    initialSubtitleLanguage,
  );
  const [offset, setOffsetState] = useState(0);
  const [nonce, setNonce] = useState(0);
  // Adult titles have to be answered before anything resolves: the viewer picks
  // censored or uncensored, and only then is a stream requested.
  const [adultVariants, setAdultVariants] = useState<string[]>([]);
  const [variant, setVariant] = useState<string | null>(null);
  const [adultChecked, setAdultChecked] = useState(false);
  const requestRef = useRef<LoadOptions>({});
  // ani stream URLs were measured valid for about 28 minutes, so the first fatal
  // player error is far more likely to be an expired URL than a dead source.
  // One forced re-resolve is allowed per episode/audio before ani is excluded.
  const aniRefreshTried = useRef(false);
  // Invisible unless Cloudflare wants a challenge. Off entirely when the server
  // is not enforcing, so an unconfigured deploy loads no third-party script.
  const challenge = useStreamChallenge(challengeRequired);

  // `refresh` is per-request on purpose: it must not be replayed by the next
  // failover, only the provider/server/exclude choices are remembered.
  const load = useCallback(
    async (options: LoadOptions = requestRef.current) => {
      requestRef.current = {
        provider: options.provider,
        server: options.server,
        exclude: options.exclude,
        variant: options.variant ?? requestRef.current.variant ?? null,
      };
      setStatus("loading");
      const query = new URLSearchParams({ audio, sublang: subtitleLanguage });
      if (options.provider) query.set("provider", options.provider);
      if (options.server) query.set("server", options.server);
      if (options.exclude?.length) query.set("exclude", options.exclude.join(","));
      if (options.refresh) query.set("refresh", "1");
      const requestedVariant = options.variant ?? requestRef.current.variant;
      if (requestedVariant) query.set("variant", requestedVariant);
      try {
        const ask = async (token: string | null) => {
          const response = await fetch(
            `/api/watch/${anilistId}/${episode}?${query}`,
            { cache: "no-store", headers: challengeHeaders(token) },
          );

          return { response, body: await response.json() };
        };
        let { response, body } = await ask(await challenge.getToken());
        // A token is single use: a stale one is worth exactly one retry, and a
        // real viewer never sees it because the widget answers invisibly.
        if (response.status === 403 && body?.error === "turnstile_failed") {
          ({ response, body } = await ask(await challenge.getToken()));
        }
        if (!response.ok) throw new Error(body.error || "stream_error");
        setData(body);
        setStatus("ready");
        setErrorMessage("");
        // A different source took over, so ani gets its one forced retry back.
        if (body?.provider !== ANI_PROVIDER) aniRefreshTried.current = false;
        return true;
      } catch (error) {
        setStatus("error");
        setErrorMessage(
          error instanceof Error ? error.message : "stream_error",
        );
        return false;
      }
    },
    [anilistId, episode, audio, subtitleLanguage, challenge.getToken],
  );

  useEffect(() => {
    const saved = readServerPref(anilistId, audio);
    setSelectedServer(saved?.server || "");
    // The first request replays the remembered choice (label + provider key).
    requestRef.current = saved
      ? { provider: saved.provider || null, server: saved.server || null }
      : {};
    try {
      setOffsetState(
        Number(localStorage.getItem(`kumori_sub_offset_v1:${anilistId}`) || 0),
      );
    } catch {}
  }, [anilistId, audio]);

  // Ask once per episode whether this is an adult title with mapped variants.
  // A non-adult title gets an empty list back and nothing else changes.
  useEffect(() => {
    let cancelled = false;
    setAdultChecked(false);
    setAdultVariants([]);
    setVariant(null);
    fetch("/api/adult/variants?anilistId=" + anilistId + "&episode=" + episode, {
      cache: "no-store",
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (cancelled) return;
        const list: string[] = Array.isArray(body?.variants)
          ? body.variants.filter(
              (value: unknown) =>
                value === "censored" || value === "uncensored",
            )
          : [];
        const saved = readVariantPref(anilistId, episode, audio);
        setAdultVariants(list);
        setVariant(saved && list.includes(saved) ? saved : null);
        setAdultChecked(true);
      })
      .catch(() => {
        if (!cancelled) setAdultChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [anilistId, episode, audio]);

  useEffect(() => {
    // Wait for the answer, then refuse to resolve an adult episode until the
    // viewer has actually chosen. Everything else loads exactly as before.
    if (!adultChecked) return;
    if (adultVariants.length > 0 && !variant) return;
    void load(variant ? { ...requestRef.current, variant } : requestRef.current);
  }, [load, nonce, adultChecked, adultVariants, variant]);

  useEffect(() => {
    aniRefreshTried.current = false;
  }, [anilistId, episode, audio]);

  /** The viewer's censored/uncensored answer. Remembered per episode. */
  const chooseVariant = (value: string) => {
    if (value !== "censored" && value !== "uncensored") return;
    writeVariantPref(anilistId, episode, audio, value);
    setVariant(value);
  };

  /** Picking a server keeps the active provider and asks for that label. */
  const selectServer = (id: string) => {
    const server = (data?.servers || []).find((item) => item.id === id);
    if (!server) return;
    const label = server.label || server.id;
    setSelectedServer(id);
    // Remember the choice with the internal provider key it belonged to.
    writeServerPref(
      anilistId,
      audio,
      data?.provider ? { server: label, provider: data.provider } : null,
    );
    void load({ provider: data?.provider || null, server: label });
  };

  const reportDead = (provider: string | undefined, reason: string) => {
    if (!provider) return;
    void fetch("/api/watch/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ anilistId, episode, audio, provider, reason }),
    }).catch(() => undefined);
  };

  /** "Backup server": ask the route for the next provider, silently. */
  const backupServer = () => {
    const current = data?.provider;
    if (!current) return;
    const exclude = [...new Set([...(requestRef.current.exclude || []), current])];
    reportDead(current, "manual_backup");
    setSelectedServer("");
    writeServerPref(anilistId, audio, null);
    setTried(exclude);
    void load({ provider: null, server: null, exclude });
  };

  /**
   * ani first gets ONE forced re-resolve (`refresh=1`, same provider, position
   * kept), because its URLs expire long before the session does. Only if that
   * fails - or the fresh stream fails too - is ani excluded and Anivexa asked.
   * Every other provider keeps the old behaviour: exclude and move on.
   */
  const refreshAniThenFallback = async () => {
    const refreshed = await load({
      provider: ANI_PROVIDER,
      server: null,
      refresh: true,
    });
    if (refreshed) return;
    const exclude = [
      ...new Set([...(requestRef.current.exclude || []), ANI_PROVIDER]),
    ];
    setSelectedServer("");
    setTried(exclude);
    writeServerPref(anilistId, audio, null);
    await load({ provider: null, server: null, exclude });
  };

  const failover = (reason = "network") => {
    const current = data?.provider;
    if (!current) return;
    reportDead(current, reason);
    if (current === ANI_PROVIDER && !aniRefreshTried.current) {
      aniRefreshTried.current = true;
      void refreshAniThenFallback();
      return;
    }
    const exclude = [...new Set([...(requestRef.current.exclude || []), current])];
    setSelectedServer("");
    setTried(exclude);
    void load({ provider: null, server: null, exclude });
  };

  const setSubtitleLanguage = (value: string) => {
    setSubtitleLanguageState(value);
    try {
      localStorage.setItem(`kumori_subtitle_language_v1:${anilistId}`, value);
      document.cookie = `subtitle_language=${encodeURIComponent(value)}; path=/; max-age=31536000`;
    } catch {}
  };
  const setOffset = (value: number) => {
    setOffsetState(value);
    try {
      localStorage.setItem(`kumori_sub_offset_v1:${anilistId}`, String(value));
    } catch {}
  };

  const servers = (data?.servers || []).map((server) => ({
    ...server,
    active: server.id === (data?.serverId || ""),
  }));
  const activeServerId =
    data?.serverId ||
    servers.find((server) => server.active)?.id ||
    servers[0]?.id ||
    "";

  const value = useMemo(
    () => ({
      audio,
      servers,
      activeServerId,
      selectedServer,
      hasBackup: Boolean(data?.hasBackup),
      activeProvider: data?.provider || "",
      availableAudio: (() => {
        const raw: any = data?.availableAudio;
        if (Array.isArray(raw))
          return { sub: raw.includes("sub"), dub: raw.includes("dub") };
        if (raw && typeof raw === "object") return raw;
        return { sub: true, dub: true };
      })(),
      status,
      errorMessage,
      tried,
      hardsub: Boolean(data?.hardsub),
      subtitles: data?.subtitles || data?.stream?.subtitles || [],
      thumbnails: data?.thumbnails,
      data,
      subtitleLanguage,
      offset,
      adultVariants,
      variant,
      chooseVariant,
      setAudio,
      selectServer,
      backupServer,
      tryNextServer: backupServer,
      failover,
      retry: () => setNonce((value) => value + 1),
      setSubtitleLanguage,
      setOffset,
    }),
    [
      audio,
      servers,
      activeServerId,
      selectedServer,
      data,
      status,
      errorMessage,
      tried,
      subtitleLanguage,
      offset,
    ],
  );
  return (
    <Context.Provider value={value}>
      {/* Empty for a real viewer: Turnstile only paints here when it wants a
          challenge, so this costs no space in the normal case. */}
      <div ref={challenge.containerRef} data-stream-challenge />
      {children}
    </Context.Provider>
  );
}

export function useWatchState() {
  const value = useContext(Context);
  if (!value) throw new Error("useWatchState must be used inside WatchState");
  return value;
}

/**
 * Prompt 35: the same value, but null outside the provider instead of throwing.
 * The player toolbar also renders on its own (a few standalone surfaces and the
 * layout tests render it directly), and a missing provider must not crash it.
 */
export function useWatchStateOptional() {
  return useContext(Context);
}
