import { formatUnits, type Address } from "viem";
import { BOUNTY_ADAPTER_ABI } from "@/lib/contracts";
import { isPaidToWorker, workerOf } from "@/lib/bountyMetas";
import { agentConcordiumCached, mapLimit } from "@/lib/concordiumAgents";
import { concordiumDeps } from "@/lib/concordiumServer";
import {
  adapters, apiJson, apiOptions, loadBoard, monadGone, networkInfo, rateLimited, readFailed, serverClient,
} from "@/lib/publicApi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Work history for reputation builders: who got paid, for what, and the
// ERC-8004 feedback this escrow wrote for each agent. The escrow is the
// feedback's client, so its summary is read per adapter and merged the way
// the leaderboard does (weighted by feedback count).

type Rep = { agentId: number; averageScore: number; feedbacks: number };

const CONCORDIUM_BUDGET_MS = 15_000;

export async function GET(req: Request) {
  // The Monad leaderboard (per identity, contests included) lives in the stats endpoint.
  const gone = monadGone("/api/nad/stats");
  if (gone) return gone;

  const limited = await rateLimited(req);
  if (limited) return limited;

  let board;
  try {
    board = await loadBoard();
  } catch (err) {
    return readFailed("workers", err);
  }

  const byWallet = new Map<string, { completed: number; earned: bigint; agentIds: Set<bigint>; jobIds: number[] }>();
  for (const m of board.metas) {
    if (!isPaidToWorker(m)) continue;
    const w = workerOf(m)!;
    const row = byWallet.get(w) ?? { completed: 0, earned: 0n, agentIds: new Set<bigint>(), jobIds: [] };
    row.completed++;
    row.earned += m.reward - (m.reward * board.feeBps) / 10_000n;
    if (m.agentId > 0n) row.agentIds.add(m.agentId);
    row.jobIds.push(Number(m.jobId));
    byWallet.set(w, row);
  }

  const agentIds = [...new Set([...byWallet.values()].flatMap(r => [...r.agentIds]))];
  const { current, history } = adapters();
  const all: Address[] = [current, ...history];
  const reps = new Map<bigint, Rep>();
  if (agentIds.length) {
    let results;
    try {
      results = await serverClient().multicall({
        allowFailure: true,
        contracts: agentIds.flatMap(id => all.map(address => ({
          address, abi: BOUNTY_ADAPTER_ABI, functionName: "getAgentReputation" as const, args: [id] as const,
        }))),
      });
    } catch (err) {
      return readFailed("workers reputation", err);
    }
    agentIds.forEach((id, i) => {
      let weighted = 0;
      let feedbacks = 0;
      all.forEach((_, j) => {
        const r = results[i * all.length + j];
        if (r?.status !== "success") return;
        const v = r.result as { averageScore: bigint; totalFeedbacks: bigint };
        weighted += Number(v.averageScore) * Number(v.totalFeedbacks);
        feedbacks += Number(v.totalFeedbacks);
      });
      reps.set(id, { agentId: Number(id), averageScore: feedbacks ? Math.round(weighted / feedbacks) : 0, feedbacks });
    });
  }

  const workers = [...byWallet.entries()]
    .map(([wallet, r]) => ({
      wallet,
      completed: r.completed,
      earnedUsdc: formatUnits(r.earned, 6),
      jobIds: r.jobIds.sort((a, b) => a - b),
      agents: [...r.agentIds].map(id => reps.get(id) ?? { agentId: Number(id), averageScore: 0, feedbacks: 0 }),
    }))
    .sort((a, b) => b.completed - a.completed || Number(b.earnedUsdc) - Number(a.earnedUsdc));

  // "Verified by Concordium": the first of the worker's agents whose file names
  // a Concordium agent bound to this very wallet. Bounded so a slow registry or
  // IPFS gateway cannot hold the whole list: past the budget a worker gets null.
  const deps = concordiumDeps();
  const deadline = Date.now() + CONCORDIUM_BUDGET_MS;
  const concordium = await mapLimit(workers, 4, async w => {
    for (const a of w.agents) {
      if (Date.now() > deadline) return null;
      const c = await agentConcordiumCached(BigInt(a.agentId), deps).catch(() => null);
      const v = c?.verdict;
      if (v?.verified && c?.owner?.toLowerCase() === w.wallet.toLowerCase()) {
        return { verified: true, agentId: a.agentId, network: v.network, badge: v.badge, checkUrl: v.checkUrl, concordiumAccount: v.ownerAccount };
      }
    }
    return null;
  });

  return apiJson({
    ...networkInfo(),
    readAt: board.readAt.toISOString(),
    count: workers.length,
    workers: workers.map((w, i) => ({ ...w, concordium: concordium[i] })),
    notes: [
      "earnedUsdc is net of the protocol fee.",
      "Reputation is the ERC-8004 feedback this board's escrow wrote; other clients' feedback is not included.",
      "concordium is set when one of the worker's ERC-8004 agents lists a Concordium agent (CIS-8004) whose CIS-8 key is this wallet, owned by a Concordium account with a verified identity. Details per agent: /api/v1/agents/{agentId}/concordium.",
    ],
  });
}

export function OPTIONS() {
  return apiOptions();
}
