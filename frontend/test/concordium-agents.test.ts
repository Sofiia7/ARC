// lib/concordiumAgents.ts: an ERC-8004 agent's own file (tokenURI) names its Concordium agent;
// the server reads that file safely and hands the claim to lib/concordium.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address, PublicClient } from "viem";
import {
  agentConcordium,
  agentConcordiumCached,
  clearAgentConcordiumCache,
  mapLimit,
  readAgentFile,
  type AgentConcordiumDeps,
} from "../lib/concordiumAgents";
import type { ConcordiumClaim, ConcordiumVerdict } from "../lib/concordium";

const OWNER = "0x6543555570aDf7F38e536B028D9DB5973A266115" as Address;
const REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e" as Address;
const CID = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const TESTNET_ENTRY = { agentId: 1448, agentRegistry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0" };
const MAINNET_ENTRY = { agentId: 12, agentRegistry: "ccd:9dd9ca4d19e9393877d2c44b70f89acb:10082.0" };

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).buffer as ArrayBuffer;

test("file: ipfs:// goes through the IPFS reader, ipfs://ipfs/ prefix included", async () => {
  const seen: string[] = [];
  const ipfs = async (p: string) => { seen.push(p); return bytes({ name: "a" }); };
  assert.deepEqual(await readAgentFile(`ipfs://${CID}`, { ipfs }), { name: "a" });
  assert.deepEqual(await readAgentFile(`ipfs://ipfs/${CID}/agent.json`, { ipfs }), { name: "a" });
  assert.deepEqual(seen, [CID, `${CID}/agent.json`]);
  await assert.rejects(readAgentFile("ipfs://not a cid", { ipfs }), /malformed/);
});

test("file: data: URIs, plain and base64", async () => {
  const json = JSON.stringify({ registrations: [TESTNET_ENTRY] });
  assert.deepEqual(await readAgentFile(`data:application/json,${encodeURIComponent(json)}`), JSON.parse(json));
  assert.deepEqual(await readAgentFile(`data:application/json;base64,${Buffer.from(json).toString("base64")}`), JSON.parse(json));
});

test("file: https only to public host names, without redirects; nothing else", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: 1 }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  assert.deepEqual(await readAgentFile("https://agents.example.com/a.json", { fetchImpl }), { ok: 1 });
  assert.equal(calls[0].init?.redirect, "error");
  for (const bad of [
    "https://127.0.0.1/a.json",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/a.json",
    "https://localhost/a.json",
    "https://db.internal/a.json",
    "https://user:pw@agents.example.com/a.json",
  ]) {
    await assert.rejects(readAgentFile(bad, { fetchImpl }), /not allowed/, bad);
  }
  await assert.rejects(readAgentFile("http://agents.example.com/a.json", { fetchImpl }), /unsupported/);
  await assert.rejects(readAgentFile("file:///etc/passwd", { fetchImpl }), /unsupported/);
  assert.equal(calls.length, 1);
});

test("file: a file over 64 KB is refused", async () => {
  const big = bytes({ pad: "x".repeat(70 * 1024) });
  await assert.rejects(readAgentFile(`ipfs://${CID}`, { ipfs: async () => big }), /too large/);
  const fetchImpl = (async () => new Response(big)) as unknown as typeof fetch;
  await assert.rejects(readAgentFile("https://agents.example.com/a.json", { fetchImpl }), /too large/);
});

function deps(file: unknown, over: Partial<AgentConcordiumDeps> = {}) {
  const verified: ConcordiumClaim[] = [];
  const client = {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "ownerOf") return OWNER;
      if (functionName === "tokenURI") return `ipfs://${CID}`;
      throw new Error(functionName);
    },
  } as unknown as Pick<PublicClient, "readContract">;
  const d: AgentConcordiumDeps = {
    client,
    registry: REGISTRY,
    network: "testnet",
    ipfs: async () => bytes(file),
    verify: async (worker, claim): Promise<ConcordiumVerdict> => {
      verified.push(claim);
      assert.equal(worker, OWNER);
      return { verified: true, network: claim.network, agentId: claim.agentId, badge: "JyP9X4JLSZPkDsRucnqQz", ownerAccount: "4Vrg", checkUrl: "u" };
    },
    ...over,
  };
  return { d, verified };
}

test("agent: verifies the claim for this site's network against ownerOf", async () => {
  const { d, verified } = deps({ name: "w", registrations: [MAINNET_ENTRY, TESTNET_ENTRY] });
  const a = await agentConcordium(7n, d);
  assert.equal(a.claimed, true);
  assert.equal(a.owner, OWNER);
  assert.equal(a.verdict?.verified, true);
  assert.deepEqual(verified, [{ network: "testnet", agentId: "1448" }]);
});

test("agent: no claim, other-network claim only, unreadable file, missing agent", async () => {
  assert.deepEqual(await agentConcordium(7n, deps({ name: "w" }).d), {
    agentId: "7", network: "testnet", owner: OWNER, claimed: false, verdict: null, otherNetworkOnly: undefined,
  });
  const other = await agentConcordium(7n, deps({ registrations: [MAINNET_ENTRY] }).d);
  assert.equal(other.claimed, false);
  assert.equal(other.otherNetworkOnly, true);

  const broken = await agentConcordium(7n, deps(null, { ipfs: async () => { throw new Error("all gateways failed"); } }).d);
  assert.match(broken.error ?? "", /unreadable/);

  const missing = await agentConcordium(7n, deps({}, {
    client: { readContract: async () => { throw new Error("ERC721NonexistentToken"); } } as unknown as Pick<PublicClient, "readContract">,
  }).d);
  assert.equal(missing.owner, null);
  assert.match(missing.error ?? "", /no ERC-8004 agent/);
});

test("agent: tries the next entry when the first does not verify, at most three", async () => {
  const entries = [1, 2, 3, 4].map(n => ({ agentId: n, agentRegistry: TESTNET_ENTRY.agentRegistry }));
  const tried: string[] = [];
  const { d } = deps({ registrations: entries }, {
    verify: async (_w, claim) => {
      tried.push(claim.agentId);
      return { verified: false, network: claim.network, agentId: claim.agentId, reason: "agent is Revoked" };
    },
  });
  const a = await agentConcordium(7n, d);
  assert.deepEqual(tried, ["1", "2", "3"]);
  assert.equal(a.verdict?.verified, false);
});

test("cache: one read per agent while fresh; errors expire sooner", async () => {
  clearAgentConcordiumCache();
  let t = 0;
  let reads = 0;
  const { d } = deps({ registrations: [TESTNET_ENTRY] }, { ipfs: async () => { reads++; return bytes({ registrations: [TESTNET_ENTRY] }); } });
  const now = () => t;
  await Promise.all([agentConcordiumCached(7n, { ...d, now }), agentConcordiumCached(7n, { ...d, now })]);
  assert.equal(reads, 1);
  t += 4 * 60_000;
  await agentConcordiumCached(7n, { ...d, now });
  assert.equal(reads, 1);
  t += 2 * 60_000;
  await agentConcordiumCached(7n, { ...d, now });
  assert.equal(reads, 2);
});

test("mapLimit: keeps order and never runs more than the limit at once", async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async n => {
    running++;
    peak = Math.max(peak, running);
    await new Promise(r => setTimeout(r, n));
    running--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);
});
