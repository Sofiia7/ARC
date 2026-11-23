import type { NextRequest } from "next/server";
import { agentConcordiumCached } from "@/lib/concordiumAgents";
import { concordiumDeps, publicConcordium } from "@/lib/concordiumServer";
import { apiJson, apiOptions, monadGone, networkInfo, rateLimited } from "@/lib/publicApi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// "Verified by Concordium" for one ERC-8004 agent: does its registration file
// name a Concordium agent whose CIS-8 key is this agent's owner address, held
// by a Concordium account with a verified identity? See lib/concordium.ts.

export async function GET(req: NextRequest, { params }: { params: Promise<{ agentId: string }> }) {
  const gone = monadGone("/api/nad/stats");
  if (gone) return gone;
  const limited = await rateLimited(req);
  if (limited) return limited;

  const { agentId: raw } = await params;
  if (!/^\d{1,30}$/.test(raw)) return apiJson({ error: "agentId must be a number." }, 400);

  const result = publicConcordium(await agentConcordiumCached(BigInt(raw), concordiumDeps()));
  const res = apiJson({ ...networkInfo(), ...result });
  // Shorter than the board's hour: a badge appears right after its owner registers.
  res.headers.set("Cache-Control", result.retryable ? "no-store" : "public, s-maxage=300, stale-while-revalidate=60");
  return res;
}

export function OPTIONS() {
  return apiOptions();
}
