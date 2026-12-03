// lib/concordium.ts: "Verified by Concordium" for workers. The worker's ERC-8004 file names a
// Concordium agent; the check walks agent_of -> CIS-8 Ethereum key -> owner_of_key -> check-badge
// against fakes shaped like the registry's real answers (captured 2026-11-23 on testnet).
import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  CONCORDIUM,
  CONCORDIUM_REQUIREMENT,
  clearConcordiumCache,
  concordiumClaims,
  concordiumNetworkFor,
  evmAddressOfKey,
  requiresConcordiumBadge,
  verifyConcordiumWorker,
  verifyConcordiumWorkerCached,
  withConcordiumRequirement,
  type ConcordiumClaim,
} from "../lib/concordium";

const worker = privateKeyToAccount(generatePrivateKey());
const PUB = worker.publicKey.slice(2); // 04 || x || y, no 0x - the registry's public_key_hex
const OWNER = "4Vrg5rkHN7m2STNTgYAqrxHE1jMAhkeZZ3rfifmtattD9PE5dK";
const BADGE = "JyP9X4JLSZPkDsRucnqQz";
const CLAIM: ConcordiumClaim = { network: "testnet", agentId: "1448" };
// CIS-8 key type names, as the registry spells them.
const UNCOMPRESSED = "secp256k1-uncompressed";
const COMPRESSED = "secp256k1-compressed";

type World = {
  agent?: Record<string, unknown> | null;
  binding?: Record<string, unknown> | null;
  check?: Record<string, unknown>;
  status?: number;
};

function agentRecord(over: Record<string, unknown> = {}) {
  return {
    network: "testnet",
    token_address: BADGE,
    token_id: "1448",
    owner_account: OWNER,
    status: "Active",
    external_reference: {
      contract_address: { index: 12801, subindex: 0 },
      kind: "Cis8",
      key: { namespace: "eip155:5042002", key_type: UNCOMPRESSED, public_key_hex: PUB },
    },
    ...over,
  };
}

function fakeRegistry(w: World) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const json = (v: unknown, status = 200) =>
      new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (w.status) return json({}, w.status);
    if (url.endsWith("/mcp")) {
      const { params } = JSON.parse(String(init?.body));
      calls.push(`${params.name}:${params.arguments.network}`);
      const value = params.name === "agent_of"
        ? (w.agent === undefined ? agentRecord() : w.agent)
        : params.name === "owner_of_key"
          ? (w.binding === undefined ? { network: "testnet", owner: OWNER, status: "Active" } : w.binding)
          : null;
      return json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(value) }], isError: false } });
    }
    calls.push(`check-badge:${new URL(url).searchParams.get("network")}`);
    return json(w.check ?? { network: "testnet", badge_valid: true, issues: [] });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("claims: reads Concordium entries from an ERC-8004 registrations array, skips the rest", () => {
  const file = {
    name: "worker",
    registrations: [
      { agentId: 7, agentRegistry: "eip155:5042002:0x8004A818BFB912233c491871b3d84c89A494BD9e" },
      { agentId: 1448, agentRegistry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0" },
      { agentId: "12", agentRegistry: "ccd:9dd9ca4d19e9393877d2c44b70f89acb:10082.0" },
      { agentId: 1448, agentRegistry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0" }, // duplicate
      { agentId: 5, agentRegistry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:99999.0" }, // unknown contract
      { agentId: -1, agentRegistry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0" },
      { agentId: 3, agentRegistry: "ccd:ffffffffffffffffffffffffffffffff:12802.0" }, // unknown chain
      "junk",
    ],
  };
  assert.deepEqual(concordiumClaims(file), [
    { network: "testnet", agentId: "1448" },
    { network: "mainnet", agentId: "12" },
  ]);
  assert.deepEqual(concordiumClaims({ name: "no registrations" }), []);
  assert.deepEqual(concordiumClaims(null), []);
});

test("networks: a testnet site takes testnet badges only, production mainnet only", () => {
  assert.equal(concordiumNetworkFor(true), "testnet");
  assert.equal(concordiumNetworkFor(false), "mainnet");
  assert.deepEqual(CONCORDIUM.testnet.cis8004, { index: 12802, subindex: 0 });
  assert.deepEqual(CONCORDIUM.mainnet.cis8, { index: 10081, subindex: 0 });
});

test("requirement: the payer's line is appended once and recognised, a mere mention is not", () => {
  const body = "# Summarise the paper\n\nSubmit a gist.\n";
  const marked = withConcordiumRequirement(body);
  assert.ok(marked.startsWith("# Summarise the paper\n\nSubmit a gist.\n\n> **Taker requirement"));
  assert.ok(marked.endsWith(`${CONCORDIUM_REQUIREMENT}\n`));
  assert.equal(withConcordiumRequirement(marked), marked);
  assert.equal(requiresConcordiumBadge(marked), true);
  assert.equal(requiresConcordiumBadge("taker requirement: verified by concordium"), true);
  assert.equal(requiresConcordiumBadge(body), false);
  assert.equal(requiresConcordiumBadge("Write about Verified by Concordium badges for agents."), false);
  assert.equal(requiresConcordiumBadge(null), false);
});

test("key: an uncompressed CIS-8 Ethereum key maps to its address, other keys do not", () => {
  const key = { namespace: "eip155:1", key_type: UNCOMPRESSED, public_key_hex: PUB };
  assert.equal(evmAddressOfKey(key), worker.address);
  assert.equal(evmAddressOfKey({ ...key, public_key_hex: PUB.slice(2) }), worker.address); // bare x || y
  assert.equal(evmAddressOfKey({ ...key, public_key_hex: `0x${PUB.toUpperCase()}` }), worker.address);
  assert.equal(evmAddressOfKey({ ...key, namespace: "solana:mainnet" }), null);
  assert.equal(evmAddressOfKey({ ...key, key_type: COMPRESSED, public_key_hex: `02${PUB.slice(2, 66)}` }), null);
  assert.equal(evmAddressOfKey({ ...key, public_key_hex: "04abcd" }), null);
});

test("verify: the full chain passes and asks every step on the claimed network", async () => {
  const { fetchImpl, calls } = fakeRegistry({});
  const v = await verifyConcordiumWorker(worker.address, CLAIM, { fetchImpl });
  assert.deepEqual(v, {
    verified: true,
    network: "testnet",
    agentId: "1448",
    badge: BADGE,
    ownerAccount: OWNER,
    checkUrl: `https://agent-registry-mcp.concordium.com/v1/badge-check/${BADGE}`,
  });
  assert.deepEqual(calls, ["agent_of:testnet", "owner_of_key:testnet", "check-badge:testnet"]);
});

test("verify: each broken link fails with its own reason", async () => {
  const other = privateKeyToAccount(generatePrivateKey());
  const cases: [World, RegExp][] = [
    [{ agent: null }, /no such agent/],
    [{ agent: agentRecord({ status: "Revoked", external_reference: undefined }) }, /Revoked/],
    [{ agent: agentRecord({ external_reference: null }) }, /no external key/],
    [{ agent: agentRecord({ external_reference: { contract_address: { index: 10081, subindex: 0 }, kind: "Cis8", key: { namespace: "eip155:1", key_type: UNCOMPRESSED, public_key_hex: PUB } } }) }, /unknown CIS-8 registry/],
    [{ agent: agentRecord({ external_reference: { contract_address: { index: 12801, subindex: 0 }, kind: "Cis8", key: { namespace: "eip155:1", key_type: UNCOMPRESSED, public_key_hex: other.publicKey.slice(2) } } }) }, /another address/],
    [{ binding: null }, /missing or revoked/],
    [{ binding: { network: "testnet", owner: OWNER, status: "Revoked" } }, /missing or revoked/],
    [{ binding: { network: "testnet", owner: "3wh1PY2WnmuXKqhrPCWuz1w8uEr1TGpD6qP7Tgp3jQkb26RtjL", status: "Active" } }, /another Concordium account/],
    [{ check: { network: "testnet", badge_valid: false, issues: [{ message: "card URL did not return HTTP 200" }] } }, /HTTP 200/],
    [{ check: { network: "mainnet", badge_valid: true, issues: [] } }, /resolved to mainnet/],
  ];
  for (const [world, reason] of cases) {
    const v = await verifyConcordiumWorker(worker.address, CLAIM, { fetchImpl: fakeRegistry(world).fetchImpl });
    assert.equal(v.verified, false, `expected failure for ${reason}`);
    if (!v.verified) {
      assert.match(v.reason, reason);
      assert.notEqual(v.retryable, true);
    }
  }
});

test("verify: a rate-limited or unreachable registry is retryable, not a verdict on the worker", async () => {
  const limited = await verifyConcordiumWorker(worker.address, CLAIM, { fetchImpl: fakeRegistry({ status: 429 }).fetchImpl });
  assert.equal(limited.verified, false);
  assert.equal(!limited.verified && limited.retryable, true);
  const down = await verifyConcordiumWorker(worker.address, CLAIM, {
    fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch,
  });
  assert.equal(!down.verified && down.retryable, true);
});

test("cache: one lookup per worker and claim while fresh, a new one after it expires", async () => {
  clearConcordiumCache();
  let t = 0;
  const { fetchImpl, calls } = fakeRegistry({});
  const now = () => t;
  const [a, b] = await Promise.all([
    verifyConcordiumWorkerCached(worker.address, CLAIM, { fetchImpl, now }),
    verifyConcordiumWorkerCached(worker.address.toLowerCase() as `0x${string}`, CLAIM, { fetchImpl, now }),
  ]);
  assert.equal(a.verified && b.verified, true);
  assert.equal(calls.length, 3);
  t += 9 * 60_000;
  await verifyConcordiumWorkerCached(worker.address, CLAIM, { fetchImpl, now });
  assert.equal(calls.length, 3);
  t += 2 * 60_000;
  await verifyConcordiumWorkerCached(worker.address, CLAIM, { fetchImpl, now });
  assert.equal(calls.length, 6);
});
