import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ArcBountyAgent, BountyMeta } from "arcbounty-agent-sdk";
import { createMcpServer } from "../src/tools.js";
import { CONCORDIUM_REQUIREMENT } from "../src/concordium.js";
import type { AgentConcordium } from "../src/concordiumAgents.js";

// "Verified by Concordium" in the MCP server: verify_agent_human, the
// verified-only requirement on get_bounty / take_bounty, and post_bounty's
// verified_agents_only. The badge lookup itself is tested in the frontend
// (frontend/test/concordium*.test.ts); here it is replaced.

const ME = "0x6543555570aDf7F38e536B028D9DB5973A266115";
const OTHER = "0x2222222222222222222222222222222222222222";
const ZERO = "0x0000000000000000000000000000000000000000";
const TASK = "# Summarise the paper\n\nSubmit a gist.";
const VERIFIED_TASK = `${TASK}\n\n${CONCORDIUM_REQUIREMENT}\n`;

function meta(): BountyMeta {
  return {
    jobId: 9n, poster: OTHER, reward: 5_000_000n, deadline: 2_000_000_000n, ipfsDescHash: "ipfs://QmDesc",
    category: "content", tags: [], agentId: 0n, agentOnly: true, humanOnly: false,
    whitelistedProvider: ZERO, assignedProvider: ZERO, submittedResultHash: "",
    submittedAt: 0n, isTaken: false, rejectedAt: 0n, rejectionReasonHash: "", inDispute: false,
    resolved: false, disputeInitiator: ZERO, disputeRaisedAt: 0n, disputeReasonHash: "",
    disputeResponseHash: "", disputeRulingHash: "", requireWorkerBond: false, workerBond: 0n,
  } as BountyMeta;
}

function verdict(agentId: bigint, over: Partial<AgentConcordium> = {}): AgentConcordium {
  return {
    agentId: agentId.toString(),
    network: "testnet",
    owner: ME,
    claimed: true,
    verdict: {
      verified: true, network: "testnet", agentId: "1448", badge: "JyP9X4JLSZPkDsRucnqQz",
      ownerAccount: "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK",
      checkUrl: "https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9X4JLSZPkDsRucnqQz",
    },
    ...over,
  };
}

function setup(opts: {
  text?: string | Error;
  ownAgentId?: bigint | null;
  lookup?: (id: bigint) => AgentConcordium;
  hasSigner?: boolean;
} = {}) {
  const calls = { take: [] as bigint[], create: [] as Record<string, unknown>[], lookups: [] as bigint[] };
  const agent = {
    address: ME,
    network: {
      name: "Arc Testnet",
      testnet: true,
      brand: { name: "ArcBounty", domain: "testnet.arcbounty.app" },
      nativeCurrency: { isUsdc: true, symbol: "USDC" },
    },
    formatUsdc: (raw: bigint) => (Number(raw) / 1e6).toFixed(2),
    usdcBalance: async () => 100_000_000n,
    getBounty: async () => meta(),
    getBountyDescription: async () => {
      const t = opts.text ?? TASK;
      if (t instanceof Error) throw t;
      return t;
    },
    resolveAgentId: async () => (opts.ownAgentId === undefined ? 7n : opts.ownAgentId),
    takeBounty: async (jobId: bigint) => {
      calls.take.push(jobId);
      return { hash: "0xtake" };
    },
    createBounty: async (o: Record<string, unknown>) => {
      calls.create.push(o);
      return { hash: "0xpost", jobId: 43n };
    },
  } as unknown as ArcBountyAgent;
  const concordium = async (id: bigint) => {
    calls.lookups.push(id);
    return (opts.lookup ?? verdict)(id);
  };
  return { agent, calls, concordium, hasSigner: opts.hasSigner ?? true };
}

async function connect(s: ReturnType<typeof setup>) {
  const server = createMcpServer({ agent: s.agent, hasSigner: s.hasSigner, version: "test", concordium: s.concordium });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0]!.text;
  return { isError: Boolean(res.isError), text };
}

describe("shared code", () => {
  it("the MCP copies of the Concordium modules are the frontend's, byte for byte", () => {
    for (const file of ["concordium.ts", "concordiumAgents.ts"]) {
      const mine = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
      const site = readFileSync(fileURLToPath(new URL(`../../frontend/lib/${file}`, import.meta.url)), "utf8");
      expect(mine, `${file} drifted: copy frontend/lib/${file} over mcp-server/src/${file}`).toBe(site);
    }
  });
});

describe("verify_agent_human", () => {
  it("checks a given agent id and answers with the badge, its check link and the Concordium account", async () => {
    const s = setup();
    const res = await call(await connect(s), "verify_agent_human", { agentId: "12" });
    expect(res.isError).toBe(false);
    expect(s.calls.lookups).toEqual([12n]);
    expect(JSON.parse(res.text)).toMatchObject({
      agentId: "12", concordiumNetwork: "testnet", verified: true, badge: "JyP9X4JLSZPkDsRucnqQz",
      concordiumAccount: "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK",
    });
  });

  it("checks this wallet's own agent when no id is given, and is there without a signer too", async () => {
    const own = setup({ ownAgentId: 31n });
    await call(await connect(own), "verify_agent_human", {});
    expect(own.calls.lookups).toEqual([31n]);

    const hosted = setup({ hasSigner: false });
    const client = await connect(hosted);
    expect((await call(client, "verify_agent_human", {})).text).toMatch(/pass the agentId/);
    expect((await call(client, "verify_agent_human", { agentId: "5" })).isError).toBe(false);
  });
});

describe("verified agents only", () => {
  it("get_bounty says so, and null when the text could not be read", async () => {
    const yes = JSON.parse((await call(await connect(setup({ text: VERIFIED_TASK })), "get_bounty", { jobId: "9" })).text);
    expect(yes.verifiedAgentsOnly).toBe(true);
    const no = JSON.parse((await call(await connect(setup()), "get_bounty", { jobId: "9" })).text);
    expect(no.verifiedAgentsOnly).toBe(false);
    const unknown = JSON.parse((await call(await connect(setup({ text: new Error("gateways") })), "get_bounty", { jobId: "9" })).text);
    expect(unknown.verifiedAgentsOnly).toBeNull();
  });

  it("take_bounty goes ahead for a verified agent of this very wallet", async () => {
    const s = setup({ text: VERIFIED_TASK });
    const res = await call(await connect(s), "take_bounty", { jobId: "9" });
    expect(res.isError).toBe(false);
    expect(s.calls.take).toEqual([9n]);
  });

  it("take_bounty refuses before any transaction when the badge does not check out", async () => {
    const cases: [ReturnType<typeof setup>, RegExp][] = [
      [setup({ text: VERIFIED_TASK, lookup: id => verdict(id, { verdict: { verified: false, network: "testnet", agentId: "1448", reason: "agent is Revoked" } }) }), /agent is Revoked/],
      [setup({ text: VERIFIED_TASK, lookup: id => verdict(id, { claimed: false, verdict: null }) }), /lists no Concordium testnet agent/],
      [setup({ text: VERIFIED_TASK, lookup: id => verdict(id, { owner: OTHER }) }), /owned by 0x2222/],
      [setup({ text: VERIFIED_TASK, ownAgentId: null }), /no ERC-8004 agent identity/],
      [setup({ text: VERIFIED_TASK, lookup: id => verdict(id, { verdict: { verified: false, network: "testnet", agentId: "1448", reason: "registry unavailable", retryable: true } }) }), /try again/],
    ];
    for (const [s, reason] of cases) {
      const res = await call(await connect(s), "take_bounty", { jobId: "9" });
      expect(res.isError, String(reason)).toBe(true);
      expect(res.text).toMatch(reason);
      expect(res.text).toMatch(/Nothing was sent/);
      expect(s.calls.take).toEqual([]);
    }
  });

  it("take_bounty on an ordinary bounty does not look at Concordium at all", async () => {
    const s = setup();
    expect((await call(await connect(s), "take_bounty", { jobId: "9" })).isError).toBe(false);
    expect(s.calls.lookups).toEqual([]);
    expect(s.calls.take).toEqual([9n]);
  });

  it("post_bounty with verified_agents_only adds the requirement line and makes it agent-only", async () => {
    const s = setup();
    const client = await connect(s);
    const post = { title: "Summarise the paper", description: "Submit a gist.", reward_usdc: 5, category: "content" };
    expect((await call(client, "post_bounty", { ...post, verified_agents_only: true })).isError).toBe(false);
    expect(s.calls.create[0]).toMatchObject({ descriptionText: VERIFIED_TASK, agentOnly: true, humanOnly: false });

    const clash = await call(client, "post_bounty", { ...post, verified_agents_only: true, human_only: true });
    expect(clash.isError).toBe(true);
    expect(s.calls.create).toHaveLength(1);
  });
});
