import { verifyToken, ProxyNotConfiguredError } from "@/app/lib/proxy/signing";
import { handleSegment } from "@/app/lib/proxy/segment-handler";
import {
  budgetRefusal,
  guardProxyRequest,
  holdUntilBodyDone,
  noteSegment,
  readSession,
  tier1Mode,
} from "@/app/lib/proxy/tier1";
export const runtime = "edge";
export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("t");
  if (!token) return new Response("invalid or expired token", { status: 403 });
  try {
    const payload = await verifyToken(token);

    // Tier 1, staged: off / shadow / enforce (docs/proxy-tier1.md). Off costs one
    // branch and nothing else.
    const blocked = await guardProxyRequest(req, payload);
    if (blocked) return blocked;
    if (tier1Mode() === "off") return await handleSegment(req, payload);

    const budget = noteSegment(payload.s ?? readSession(req));
    const refused = budgetRefusal(budget);
    if (refused) {
      budget.release();

      return refused;
    }

    try {
      return holdUntilBodyDone(await handleSegment(req, payload), budget.release);
    } catch (error) {
      budget.release();
      throw error;
    }
  } catch (error) {
    const configured = !(error instanceof ProxyNotConfiguredError);
    return new Response(configured ? "invalid or expired token" : "proxy_not_configured", { status: configured ? 403 : 500 });
  }
}
export function OPTIONS() { return new Response(null, { status: 204 }); }
