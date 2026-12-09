# Tier 1 stream hardening

What is possible for an aggregator, what is not, and how to turn it on without
breaking playback.

## What this is not

KumoriTV does not package or encrypt the media. The bytes come from third-party
HLS hosts, so CENC, Widevine L1, FairPlay and A/B watermarking are not available
at any price: there is no asset of ours to encrypt. Buying a DRM licence would
not change that. Screen recording cannot be stopped by any web player.

What can be stopped is the thing that actually happens: a copied URL, a hotlink,
yt-dlp, or a player someone points at our proxy.

## What is implemented

| Control | Where | Effect |
| --- | --- | --- |
| Short manifest token | `tokenTtlSeconds("manifest")`, default 120s | A pasted player URL dies within minutes |
| Segment tokens | default 3600s | Long enough for one episode: hls.js cannot refresh a VOD playlist it has parsed |
| Session binding | `kumori_stream_sid` cookie, minted by `POST`/`GET /api/watch/...` | A URL copied to another browser fails |
| IP subnet binding | `/24` for IPv4, `/48` for IPv6 | A URL copied to another network fails; a phone changing cell does not |
| User-agent binding | SHA-256 fingerprint, first 16 hex | A URL pasted into VLC or ffmpeg fails |
| Per-session quota | `PROXY_SEGMENT_QUOTA_PER_HOUR`, default 3000 | A script pulling faster than real time is cut off |
| Concurrency cap | `PROXY_SEGMENT_CONCURRENCY`, default 4 | A scraper opening tens of connections is cut off |
| Turnstile | `TURNSTILE_ENFORCE` + `TURNSTILE_SECRET_KEY` + `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | The endpoint that mints streams can require a challenge. The watch page carries the widget (`app/components/Turnstile/StreamChallenge.tsx`), invisible unless Cloudflare asks |

Every check is per isolate. A shared counter would add a network hop to every
segment, which is the one cost this site cannot pay.

## The binding is not cached

`app/api/watch/[anilistId]/[episode]/route.ts` caches a resolved stream for 5 to
10 minutes, and that cache key has no user in it. A signed URL minted for one
visitor carries that visitor's session, subnet and agent, so caching it would
hand every other visitor a guaranteed mismatch. The cache therefore stores the
upstream targets (a `SigningPlan`) and the URLs are minted per response. This also
means the cache no longer holds working links.

## Rollout

Do these in order. Each step is one environment variable and needs no deploy.

1. **`PROXY_TIER1_MODE` unset (off).** Merging changes nothing. This is the
   default, and every route short-circuits on the first branch.
2. **`PROXY_TIER1_MODE=shadow`.** Every check runs, mismatches are logged as
   `[proxy-tier1] binding_subnet mode=shadow ...`, nothing is blocked. Leave it
   for a day and read the logs. `binding_agent` firing often means a client
   switches UA mid-session; `binding_subnet` firing often means mobile carriers
   are renumbering inside a session.
3. **Fix what step 2 finds** before enforcing: raise the subnet mask in
   `ipSubnet()` if carriers renumber, or drop the agent check if a real client
   churns its UA.
4. **`PROXY_TIER1_MODE=enforce`.** Mismatches are now 403
   `binding_mismatch:<reason>`. Tokens minted before the deploy have no binding;
   they are logged as `legacy_token` and allowed, and they age out on their own
   within one segment lifetime.
5. **Turnstile, last.** It needs `NEXT_PUBLIC_TURNSTILE_SITE_KEY` in the build and
   in this change. Server verification is ready: it reads `x-turnstile-token` or
   `?turnstile=`, verifies against Cloudflare, and **fails open** if Cloudflare is
   unreachable or no secret is set. The widget is now on the watch page, so the
   order is: set `NEXT_PUBLIC_TURNSTILE_SITE_KEY` and rebuild, then
   `TURNSTILE_SECRET_KEY`, then `TURNSTILE_ENFORCE=1`. Setting the last one
   before the site key is in the build refuses every viewer.

### Rollback

Unset `PROXY_TIER1_MODE` and the old behaviour returns on the next request. If a
short manifest lifetime ever misbehaves, `PROXY_MANIFEST_TTL_SECONDS=14400`
restores the old four hours without a deploy.

## Why the manifest lifetime is safe at 120s

The manifest token is used exactly once: when the player loads the playlist. The
segment URLs inside it are minted at that moment with their own, longer lifetime,
so a 45 minute episode never needs the manifest again. The one case that can
notice is a tab that fetches a stream and does not start playback for two minutes;
the player's Retry re-requests `/api/watch/...`, which mints a fresh manifest URL.

## What is still open

- **Nothing on Turnstile.** Server and widget are both shipped. The widget is
  inert until `NEXT_PUBLIC_TURNSTILE_SITE_KEY` is set in the build, and the route
  only checks a token once `TURNSTILE_ENFORCE` and `TURNSTILE_SECRET_KEY` are set.
- **A shared quota across instances.** Per-isolate counters mean a script spread
  over many instances gets many allowances. Stopping that needs a KV or Redis
  counter on the hot path, which is a latency decision, not a coding one.
- **Per-session playback tokens tied to the episode.** Today the binding proves
  "same viewer"; it does not prove "same episode".
