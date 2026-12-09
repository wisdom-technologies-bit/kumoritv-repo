import {
  verifyToken,
  signToken,
  ProxyNotConfiguredError,
} from "@/app/lib/proxy/signing";
import { readResponseText, safeFetch } from "@/app/lib/proxy/upstream";
import {
  directSegmentHostsFor,
  directSegmentUrl,
} from "@/app/lib/proxy/direct-segments";
import { guardProxyRequest, tokenTtlSeconds } from "@/app/lib/proxy/tier1";

export const runtime = "edge";

const bad = (status: number, message: string) =>
  new Response(message, { status });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Optional per-host allowlist of segment hosts that may be left ABSOLUTE in a
 * rewritten playlist, so their segments load straight from the CDN instead of
 * through this server (Railway bandwidth).
 *
 * Only the segment snapshots the ani provider serves were measured as safe for
 * this: `hls1.drama1.cfd` is CORS-open (`*`), needs no Referer, and serves
 * `video/mp2t` under `*.ts.jpg` names. Playlists, key playlists, EXT-X-MAP and
 * subtitles always stay proxied - only media segments can be direct.
 *
 * Unset or empty keeps the documented default host; `none`/`off` disables the
 * behaviour entirely. Any other Anivexa host is never in this list, so its
 * playlists are rewritten exactly as before.
 */
const DEFAULT_DIRECT_SEGMENT_HOSTS = "hls1.drama1.cfd";

function directSegmentHosts(): string[] {
  const raw = process.env.DIRECT_SEGMENT_HOSTS;
  const value = !raw || !raw.trim() ? DEFAULT_DIRECT_SEGMENT_HOSTS : raw;
  if (/^(none|off|0|false)$/i.test(value.trim())) return [];
  return value
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/** Is this segment URL on a host we are allowed to serve directly? */
function isDirectSegment(url: string, base: string, hosts: string[]) {
  return directSegmentUrl(url, base, hosts);
}

type PlaylistResult = {
  response: Response;
  finalUrl: string;
  text: string;
};

async function fetchPlaylist(
  url: string,
  headers: Record<string, string>,
): Promise<PlaylistResult> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await wait(attempt === 2 ? 150 : 400);

    try {
      const upstream = await safeFetch(url, { headers, timeoutMs: 5_000 });
      const response = upstream.response;
      const text = response.ok
        ? await readResponseText(response, {
          maxBytes: 3_000_000,
          timeoutMs: 4_000,
        })
        : "";
      const shouldRetry =
        response.status >= 500 ||
        [403, 408, 425, 429].includes(response.status) ||
        /^\s*<(?:!|html)/i.test(text);

      if (shouldRetry && attempt < 3) {
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { response, finalUrl: upstream.finalUrl, text: "" };
      }

      return { response, finalUrl: upstream.finalUrl, text };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "upstream_body_too_large"
      ) {
        throw error;
      }

      if (attempt === 3) throw new Error("upstream timeout");
    }
  }

  throw new Error("upstream blocked");
}

type Binding = { s?: string; n?: string; a?: string };

/**
 * Mint a child URL, carrying the parent token's binding and giving each kind its
 * own lifetime.
 *
 * The manifest token is used once, when the player loads the playlist, so it is
 * short. The segment tokens are minted HERE, inside the playlist, and are the
 * ones a whole episode spends: they get an hour, because hls.js cannot refresh a
 * VOD playlist it has already parsed.
 */
async function make(
  kind: string,
  url: string,
  base: string,
  headers: Record<string, string>,
  binding: Binding,
) {
  const upstreamUrl = new URL(url, base).toString();
  const ttl = tokenTtlSeconds(kind === "manifest" ? "manifest" : "segment");
  const token = await signToken({
    u: upstreamUrl,
    h: headers,
    e: Math.floor(Date.now() / 1000) + ttl,
    ...binding,
  });
  return `/api/proxy/${kind}?t=${encodeURIComponent(token)}`;
}

export async function GET(req: Request) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204 });

  const token = new URL(req.url).searchParams.get("t");
  if (!token) return bad(403, "invalid or expired token");

  let payload: Awaited<ReturnType<typeof verifyToken>>;
  try {
    payload = await verifyToken(token);
  } catch (error) {
    const configured = error instanceof ProxyNotConfiguredError;
    return bad(
      configured ? 500 : 403,
      configured ? "proxy_not_configured" : "invalid or expired token",
    );
  }

  // Tier 1, staged: off / shadow / enforce (docs/proxy-tier1.md).
  const blocked = await guardProxyRequest(req, payload);
  if (blocked) return blocked;

  // The child URLs belong to the same viewer as the parent token.
  const binding: Binding = { s: payload.s, n: payload.n, a: payload.a };

  try {
    const upstream = await fetchPlaylist(payload.u, payload.h || {});
    if (!upstream.response.ok) {
      return bad(502, `upstream status ${upstream.response.status}`);
    }

    const text = upstream.text.replace(/^\uFEFF/, "").trimStart();
    if (text.length > 3_000_000 || !text.startsWith("#EXTM3U")) {
      return bad(
        502,
        text.length > 3_000_000
          ? "playlist too large"
          : "upstream did not return a playlist",
      );
    }

    // NEVER direct for a stream that needs a Referer (AniKoto/MegaPlay): the
    // browser cannot send one, so every byte must stay on the signed proxy.
    const directHosts = directSegmentHostsFor(payload.h, directSegmentHosts());
    const lines = text.split(/\r?\n/);
    const outputLines: string[] = [];
    let variant = false;
    const segmentRuntime = (process.env.PROXY_SEGMENT_RUNTIME || "")
      .trim()
      .toLowerCase();
    const segmentKind = ["node", "nodejs", "1", "true"].includes(segmentRuntime)
      ? "segment-node"
      : "segment";

    for (const line of lines) {
      if (line.startsWith("#EXT-X-STREAM-INF")) {
        variant = true;
        outputLines.push(line);
        continue;
      }

      if (line.startsWith("#")) {
        const kind =
          line.includes("EXT-X-MEDIA") ||
          line.includes("EXT-X-I-FRAME-STREAM-INF")
            ? "manifest"
            : segmentKind;
        let next = line;

        for (const match of line.matchAll(/URI="([^"]+)"/g)) {
          next = next.replace(
            `URI="${match[1]}"`,
            `URI="${await make(kind, match[1], upstream.finalUrl, payload.h || {}, binding)}"`,
          );
        }

        outputLines.push(next);
        continue;
      }

      if (!line.trim()) {
        outputLines.push(line);
        continue;
      }

      const direct = variant
        ? null
        : isDirectSegment(line, upstream.finalUrl, directHosts);
      outputLines.push(
        direct ||
          (await make(
            variant ? "manifest" : segmentKind,
            line,
            upstream.finalUrl,
            payload.h || {},
            binding,
          )),
      );
      variant = false;
    }

    const output = outputLines.join("\n");
    return new Response(output, {
      headers: {
        "content-type": "application/vnd.apple.mpegurl",
        "cache-control": output.includes("#EXT-X-ENDLIST")
          ? "private, max-age=300"
          : "private, max-age=0, must-revalidate",
      },
    });
  } catch (error) {
    return bad(
      502,
      error instanceof Error && error.message === "upstream_body_too_large"
        ? "playlist too large"
        : error instanceof Error && error.message === "upstream timeout"
          ? "upstream timeout"
          : "upstream fetch failed",
    );
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204 });
}
