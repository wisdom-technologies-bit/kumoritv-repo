import { runInBackground } from "@/app/lib/background";
import { ANIVEXA_BASE } from "@/app/lib/anivexa/client";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { createAdminClient } from "@/app/lib/supabase/admin";
import type { Database } from "@/app/lib/supabase/database.types";
import { getWatchEpisodeResult } from "@/app/lib/watch/episode-data";
import { importAnime } from "@/app/lib/anime-db/import";
import { proxyUrl, ProxyNotConfiguredError } from "@/app/lib/proxy/signing";
import {
  clientIp,
  currentBinding,
  mintSession,
  readSession,
  sessionCookie,
  sessionCookieName,
  tokenTtlSeconds,
  turnstileEnabled,
  verifyTurnstile,
} from "@/app/lib/proxy/tier1";
import { normalizeSubtitles } from "@/app/lib/watch/subtitles";
import { normalizeIntroOutro } from "@/app/lib/watch/intro";
import { qualifyStream } from "@/app/lib/watch/qualify";
import {
  normalizeProviderStreams,
  buildServerButtons,
  activeServerId,
  toServerList,
} from "@/app/lib/watch/streams";
import { streamRequestHeaders, DEFAULT_UA } from "@/app/lib/watch/headers";
import { probeStream } from "@/app/lib/watch/probe";
import { providerRank } from "@/app/lib/watch/order";
import { normalizeVariant } from "@/app/lib/watch/adult/config";
import { resolveAdultWatch } from "@/app/lib/watch/adult/resolve";
import {
  ANI_PROVIDER,
  aniGate,
  lookupMalId,
  recordAniOutcome,
  resolveAni,
  type AniTraceEntry,
  type AniWinner,
} from "@/app/lib/ani";

/** Supabase resolves with `{ error }` instead of throwing, so log the result. */
function backgroundUpdate(query: PromiseLike<any>) {
  runInBackground(
    async () => {
      const result = await query;
      if (result?.error)
        console.error("[WATCH] Background database update failed:", result.error);
    },
    { label: "watch db update" },
  );
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const cache = new Map<string, { at: number; value: any; plan?: SigningPlan; ttl?: number }>();
/** Anivexa answers keep the 5 minute TTL; an ani answer may live 10 minutes. */
const WATCH_CACHE_TTL_MS = 300_000;
const ANI_WATCH_CACHE_TTL_MS = 600_000;
/**
 * What a cached answer needs in order to be signed for whoever asks for it.
 *
 * The cache below is shared by every visitor (its key has no user in it), so it
 * must NOT hold signed URLs: a token minted for one visitor carries that
 * visitor's session, subnet and user agent, and handing it to anyone else is a
 * guaranteed binding mismatch. The cache keeps the upstream targets; the URLs are
 * minted per response, which also means the cache stops leaking working links.
 */
type SigningPlan = {
  stream: {
    kind: "manifest" | "segment";
    u: string;
    h?: Record<string, string>;
    f?: string;
  } | null;
  thumbnails: { u: string; h?: Record<string, string> } | null;
  subtitles: Array<{ u: string; h?: Record<string, string> }>;
};

const expiresIn = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;

/** A cache entry written before the plan existed has nothing to sign. */
const emptyPlan: SigningPlan = { stream: null, thumbnails: null, subtitles: [] };

async function signWatchResult(
  result: any,
  plan: SigningPlan,
  binding: { s?: string; n?: string; a?: string },
): Promise<any> {
  const signed = { ...result };

  if (plan.stream) {
    signed.url = await proxyUrl(plan.stream.kind, {
      u: plan.stream.u,
      h: plan.stream.h,
      ...(plan.stream.f ? { f: plan.stream.f } : {}),
      e: expiresIn(tokenTtlSeconds(plan.stream.kind === "manifest" ? "manifest" : "segment")),
      ...binding,
    });
  }

  // Only replace what this plan owns: a result from another branch keeps its own
  // value instead of being blanked.
  signed.thumbnails = plan.thumbnails
    ? {
        url: await proxyUrl("thumbnailvtt", {
          u: plan.thumbnails.u,
          h: plan.thumbnails.h,
          f: "vtt",
          e: expiresIn(tokenTtlSeconds("asset")),
          ...binding,
        }),
      }
    : (result.thumbnails ?? null);

  signed.subtitles = await Promise.all(
    (result.subtitles || []).map(async (track: any, index: number) => {
      const source = plan.subtitles[index];
      if (!source) return track;

      return {
        ...track,
        url: await proxyUrl("subtitle", {
          u: source.u,
          h: source.h,
          f: "vtt",
          e: expiresIn(tokenTtlSeconds("asset")),
          ...binding,
        }),
      };
    }),
  );

  return signed;
}

function watchCacheKey(input: {
  id: string | number;
  episode: string | number;
  provider?: string | null;
  server?: string | null;
  exclude?: string[];
  audio: string;
  sublang: string;
}) {
  return [
    input.id,
    input.episode,
    input.provider || "",
    input.server || "",
    input.exclude?.join(",") || "",
    input.audio,
    input.sublang.trim().toLowerCase(),
  ].join("-");
}
const hits = new Map<string, number[]>();
const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "private, max-age=60",
    },
  });
function valid(id: string, max: number) {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 && n < max ? n : null;
}
async function resolveProvider(
  provider: string,
  entry: any,
  audio: string,
  exclude: string[],
  trace: any[],
  requestedServer?: string | null,
) {
  const started = Date.now();
  try {
    const endpoint = new URL(
      String(entry.episodeId).replace(/^\/+/, ""),
      `${ANIVEXA_BASE.replace(/\/+$/, "")}/`,
    ).toString();
    const response = await fetch(endpoint, {
      headers: { "user-agent": DEFAULT_UA },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw Error(`upstream_${response.status}`);
    const upstream = await response.json();
    // One normaliser for every provider shape (streams[], streams+embeds,
    // mkissa sources[]). An unknown shape yields no candidates instead of a
    // crash.
    const streams = normalizeProviderStreams(upstream);
    const qualified = streams.filter(
      (s: any) => qualifyStream(s, { audio, provider, exclude }).ok,
    );
    const candidates = qualified.sort(
      (a: any, b: any) =>
        Number(requestedServer && b.server === requestedServer) -
          Number(requestedServer && a.server === requestedServer) ||
        Number(b.isActive === true) - Number(a.isActive === true) ||
        Number(b.priority || 0) - Number(a.priority || 0) ||
        Number(a.index || 0) - Number(b.index || 0),
    );
    const seen = new Set<string>();
    for (const stream of candidates) {
      const key = String(stream.server || "").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const headers = streamRequestHeaders(stream);
      const probe = await probeStream(stream, headers);
      trace.push({
        provider,
        server: stream.server,
        type: stream.type,
        probe: probe.segments || null,
        failures: probe.failures || 0,
      });
      if (
        probe.ok ||
        (probe.unstable &&
          !candidates.some((candidate: any) => candidate !== stream))
      ) {
        trace.push({
          provider,
          ms: Date.now() - started,
          outcome: "success",
          server: stream.server,
          type: stream.type,
        });
        return {
          provider,
          server: stream.server,
          stream,
          json: upstream,
          headers,
          embedOnly: !!probe.embedOnly,
        };
      }
    }
    trace.push({
      provider,
      ms: Date.now() - started,
      outcome: "failed",
      reason: qualified.length ? "probe_failed" : "no_qualified_stream",
    });
    return null;
  } catch (error) {
    trace.push({
      provider,
      ms: Date.now() - started,
      outcome: "failed",
      reason: error instanceof Error ? error.message : "network_error",
    });
    return null;
  }
}
type AudioChoice = "sub" | "dub";

/**
 * ani first, Anivexa second.
 *
 * This runs BEFORE the Anivexa loop and returns the same `winner` shape, so every
 * downstream step (proxy signing, subtitles, server buttons, response) is shared.
 * Any problem at all - flag off, rollout bucket, no MAL id, an error code, an
 * unverified stream, a timeout, an open breaker, a failed probe - returns
 * `winner: null` and the caller continues with the existing Anivexa path exactly
 * as before. In explicit mode (`provider=ani`) the caller stops instead.
 *
 * `trace` is only filled when the request asked for `debug=1`, so a normal
 * response is byte-for-byte what it was before this provider existed.
 */
async function tryAni(input: {
  row: { mal_id?: number | null } | null;
  db: SupabaseClient<Database> | null;
  anilistId: number;
  episode: number;
  audio: AudioChoice;
  requestedProvider?: string | null;
  exclude: string[];
  refresh: boolean;
  sublang: string;
  trace: AniTraceEntry[];
  debug: boolean;
}): Promise<{ winner: AniWinner | null; reason: string }> {
  const gate = aniGate({
    anilistId: input.anilistId,
    audio: input.audio,
    requestedProvider: input.requestedProvider,
    exclude: input.exclude,
  });
  if (!gate.attempt) {
    recordAniOutcome({ outcome: "skipped", reason: gate.reason, ms: 0 });
    if (input.debug)
      input.trace.push({
        provider: ANI_PROVIDER,
        outcome: "skipped",
        reason: gate.reason,
        ms: 0,
      });
    return { winner: null, reason: gate.reason };
  }

  const malId = input.row?.mal_id
    ? Number(input.row.mal_id)
    : await lookupMalId(input.db, input.anilistId);

  const outcome = await resolveAni({
    anilistId: input.anilistId,
    episode: input.episode,
    audio: input.audio,
    malId,
    refresh: input.refresh,
    sublang: input.sublang,
  });

  if (input.debug)
    input.trace.push({
      provider: ANI_PROVIDER,
      outcome: outcome.winner ? "success" : "failed",
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ms: outcome.ms,
    });

  if (!outcome.winner && input.requestedProvider !== ANI_PROVIDER)
    recordAniOutcome({
      outcome: "fallback_to_anivexa",
      reason: outcome.reason ?? "internal_error",
      ms: outcome.ms,
    });

  return { winner: outcome.winner, reason: outcome.reason ?? "internal_error" };
}

export async function GET(
  request: Request,
  { params }: { params: { anilistId: string; episode: string } },
) {
  const id = valid(params.anilistId, 1e9),
    episode = valid(params.episode, 10000),
    url = new URL(request.url),
    audio = url.searchParams.get("audio") || "sub",
    sublang = url.searchParams.get("sublang") || "en",
    exclude = (url.searchParams.get("exclude") || "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
    refresh = url.searchParams.get("refresh") === "1",
    debug = url.searchParams.get("debug") === "1",
    requestedProvider = url.searchParams.get("provider"),
    requestedServer = url.searchParams.get("server"),
    // Named only when the viewer has chosen censored or uncensored. A request
    // without it never enters the adult branch below.
    variant = normalizeVariant(url.searchParams.get("variant"));
  if (!id || !episode) return json({ error: "invalid_episode" }, 400);
  if (!["sub", "dub"].includes(audio))
    return json({ error: "invalid_audio" }, 400);

  // Tier 1, staged: off unless TURNSTILE_ENFORCE is set AND the client widget is
  // deployed (docs/proxy-tier1.md). Fails open if Cloudflare is unreachable.
  if (turnstileEnabled()) {
    const verdict = await verifyTurnstile(
      request.headers.get("x-turnstile-token") || url.searchParams.get("turnstile"),
      clientIp(request),
    );
    if (!verdict.ok)
      return json({ error: "turnstile_failed", reason: verdict.reason }, 403);
  }
  // The trusted-peer rule from tier1: a caller-supplied header must not be able
  // to mint itself a fresh bucket.
  const ip = clientIp(request) || "unknown",
    now = Date.now(),
    recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= 40) return json({ error: "rate_limited" }, 429);
  recent.push(now);
  hits.set(ip, recent);
  const key = watchCacheKey({
      id,
      episode,
      provider: requestedProvider,
      server: requestedServer,
      exclude,
      audio,
      sublang,
    }),
    cached = cache.get(key);

  // The binding is per request, never cached: the same resolved stream is signed
  // again for whoever is asking.
  const existingSession = readSession(request);
  const session = existingSession ?? mintSession();
  if (!existingSession) {
    try {
      // One cookie, so the token's session survives the segment requests that
      // follow. httpOnly: nothing in the page needs to read it.
      cookies().set({
        name: sessionCookieName(),
        value: session,
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 43_200,
      });
    } catch {
      // No mutable cookie context: the token still carries the id, and a missing
      // cookie is not a binding mismatch on its own.
    }
  }
  const binding = await currentBinding(request, session);

  if (
    !refresh &&
    !debug &&
    cached &&
    now - cached.at < (cached.ttl ?? WATCH_CACHE_TTL_MS)
  )
    return json(await signWatchResult(cached.value, cached.plan ?? emptyPlan, binding));
  const db: any = createAdminClient();
  if (!db) return json({ error: "database_unavailable" }, 500);

  // Adult titles resolve through the watchhentai service. This block runs only
  // when the request carries a variant, so an ordinary request takes exactly the
  // path it took before: no extra query, no extra branch, no new provider.
  // `resolveAdultWatch` re-checks that the title really is adult and that the
  // episode is mapped, and reports "skip" for anything else.
  if (variant) {
    const decision = await resolveAdultWatch({
      db,
      anilistId: id,
      episode,
      variant,
      proxy: proxyUrl as any,
      fetchImpl: fetch,
    });
    if (decision.kind === "ok") return json(decision.body);
    if (decision.kind === "unavailable")
      return json(
        {
          error: decision.code,
          message: decision.message,
          variants: decision.variants ?? [],
        },
        409,
      );
  }
  let { data: row } = await getWatchEpisodeResult(db, id, episode);
  if (!row) {
    await importAnime(id, { source: "open", timeoutMs: 20000 });
    ({ data: row } = await getWatchEpisodeResult(db, id, episode));
  }
  if (!row) return json({ error: "episode_not_found" }, 404);
  const allProviders = Array.isArray(row[`${audio}_providers`])
    ? row[`${audio}_providers`]
    : [];
  // Our own API is not an Anivexa provider row, so it is never in this list: it
  // is asked separately, before the Anivexa loop, and never written back.
  const explicitAni = requestedProvider === ANI_PROVIDER;
  if (
    requestedProvider &&
    !explicitAni &&
    !allProviders.some((p: any) => p.provider === requestedProvider)
  )
    return json({ error: "unknown_provider" }, 400);
  const providers = explicitAni
    ? []
    : allProviders.filter(
        (p: any) => !requestedProvider || p.provider === requestedProvider,
      );
  const trace: any[] = [];
  let winner: any = null;
  const aniOutcome = await tryAni({
    row,
    db,
    anilistId: id as number,
    episode: episode as number,
    audio: audio as AudioChoice,
    requestedProvider,
    exclude,
    refresh,
    sublang,
    trace,
    debug,
  });
  if (aniOutcome.winner) winner = aniOutcome.winner;
  else if (explicitAni) {
    // Explicit mode never falls back silently: the viewer asked for ani.
    return json(
      {
        error: "no_playable_stream",
        provider: ANI_PROVIDER,
        tried: [{ provider: ANI_PROVIDER, reason: aniOutcome.reason }],
      },
      502,
    );
  }
  if (!winner && !providers.length) {
    const availableAudio = ["sub", "dub"].filter(
      (a) =>
        Array.isArray(row[`${a}_providers`]) && row[`${a}_providers`].length,
    );
    return json({ error: "no_providers", availableAudio }, 404);
  }
  const fast =
    !refresh &&
    row.resolved_provider &&
    row.resolved_audio === audio &&
    row.resolved_at &&
    now - new Date(row.resolved_at).getTime() < 21600000 &&
    !exclude.includes(row.resolved_provider);
  if (fast) {
    const found = providers.find(
      (p: any) => p.provider === row.resolved_provider,
    );
    if (found)
      winner = await resolveProvider(
        found.provider,
        found,
        audio,
        exclude,
        trace,
        requestedServer,
      );
  }
  if (!winner) {
    const ordered = [...providers]
      .filter((p: any) => !exclude.includes(p.provider))
      .sort(
        (a: any, b: any) => providerRank(a.provider) - providerRank(b.provider),
      );
    const results = await Promise.all(
      ordered
        .slice(0, 6)
        .map((p: any) =>
          resolveProvider(
            p.provider,
            p,
            audio,
            exclude,
            trace,
            requestedServer,
          ),
        ),
    );
    const nonEmbed = results.find((r) => r && !r.embedOnly);
    winner = nonEmbed || results.find(Boolean);
  }
  if (!winner) {
    backgroundUpdate(
      db
        .from("episodes")
        .update({
          needs_resync: true,
          resync_requested_at: new Date().toISOString(),
        })
        .eq("play_id", row.play_id),
    );
    return json(
      {
        error: "no_playable_stream",
        tried: trace.map((x) => ({
          provider: x.provider,
          reason: x.reason || x.outcome,
        })),
      },
      502,
    );
  }
  const stream = winner.stream,
    // ani tracks arrive already in the public shape (its own labels and language
    // codes, provider default first); Anivexa keeps its existing normaliser.
    normalized = winner.subtitles
      ? { subtitles: winner.subtitles, thumbnails: winner.thumbnails ?? null }
      : normalizeSubtitles(stream.subtitles, winner.json.subtitles, sublang),
    subs = normalized.subtitles,
    intro = normalizeIntroOutro(winner.json, stream),
    availableAudio = ["sub", "dub"].filter(
      (a) =>
        Array.isArray(row[`${a}_providers`]) && row[`${a}_providers`].length,
    );
  // The UI only ever shows SERVER names, one button per distinct name, from
  // the provider that actually resolved. Other providers stay silent backups.
  const winnerStreams = normalizeProviderStreams(winner.json);
  const buttons = buildServerButtons(winnerStreams, { requestedServer });
  const activeId = activeServerId(buttons, stream) || buttons[0]?.id || "";
  const servers = toServerList(buttons, activeId);
  // A backup exists while another provider for this audio has not been tried.
  const hasBackup = allProviders.some(
    (p: any) => p.provider !== winner.provider && !exclude.includes(p.provider),
  );
  let result: any = {
    anilistId: id,
    episode,
    audio,
    provider: winner.provider,
    server: winner.server,
    serverId: activeId,
    hasBackup,
    type: stream.type,
    url: null,
    subtitles: [],
    thumbnails: null,
    intro: intro.intro,
    outro: intro.outro,
    availableAudio,
    servers,
    resolvedAt: new Date().toISOString(),
  };
  // Built here, signed below: the plan is what the cache stores.
  const plan: SigningPlan = { stream: null, thumbnails: null, subtitles: [] };
  try {
    if (stream.type === "embed")
      result.embedUrl = stream.embedUrl || stream.url;
    else {
      plan.stream = {
        kind: stream.type === "hls" ? "manifest" : "segment",
        u: stream.url,
        h: winner.headers,
        ...(stream.type === "mp4" ? { f: "mp4" } : {}),
      };
      plan.thumbnails = normalized.thumbnails
        ? { u: normalized.thumbnails.upstreamUrl, h: winner.headers }
        : null;
      plan.subtitles = subs.map((s: any) => ({ u: s.url, h: winner.headers }));
      result.subtitles = subs.map((s: any) => ({ ...s, url: "" }));
    }
  } catch (error) {
    if (error instanceof ProxyNotConfiguredError && !result.embedUrl)
      return json({ error: "proxy_not_configured" }, 500);
    throw error;
  }
  // "ani" is never written to resolved_provider / sub_providers / dub_providers:
  // those columns describe Anivexa's view of the episode and the importer fills
  // them. ani keeps its own 10 minute cache instead.
  if (winner.provider !== ANI_PROVIDER)
    backgroundUpdate(
      db
        .from("episodes")
        .update({
          resolved_provider: winner.provider,
          resolved_audio: audio,
          resolved_at: new Date().toISOString(),
          needs_resync: false,
        })
        .eq("play_id", row.play_id),
    );
  if (debug) {
    result.trace = trace;
  } else {
    cache.set(key, {
      at: now,
      value: result,
      plan,
      ttl:
        winner.provider === ANI_PROVIDER
          ? ANI_WATCH_CACHE_TTL_MS
          : WATCH_CACHE_TTL_MS,
    });
  }
  return json(await signWatchResult(result, plan, binding));
}
