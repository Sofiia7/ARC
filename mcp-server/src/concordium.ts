import type { Address } from "viem";
import { publicKeyToAddress } from "viem/accounts";

// "Verified by Concordium" for ArcBounty workers (Encode x Concordium Trusted
// Agents hackathon, 11-12.2026).
//
// A worker shows that an identity-verified human stands behind it by listing
// its Concordium agent in the `registrations` array of its own ERC-8004
// registration file. That is the entry Concordium's get_badge_json hands out:
//
//   { "agentId": 1448, "agentRegistry": "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0" }
//
// The entry is only a claim, so the check walks the binding on Concordium:
//   1. agent_of: the agent exists in the CIS-8004 registry and is Active.
//   2. Its external_reference is a CIS-8 Ethereum key, and the address of
//      that key IS the worker's address.
//   3. owner_of_key: the CIS-8 binding is Active and owned by the same
//      Concordium account. The CIS-8 contract checked the Ethereum signature
//      when the binding was made, and that account holds a Concordium ID.
//   4. check-badge: Concordium's own verdict on the badge is valid.
//
// Nothing in their stack looks agents up by Ethereum address (checked
// 2026-11-23: REST, MCP and indexer all key on the badge or the public key),
// which is why the check starts from the worker's own file.
//
// Networks are never mixed. A testnet identity is a form anyone fills in with
// any name, so the production site accepts only mainnet badges and the
// testnet site only testnet ones (see concordiumNetworkFor).

export type ConcordiumNetwork = "mainnet" | "testnet";

type ContractRef = { index: number; subindex: number };

/** Read from the registry's own contract_info and the registry app config, 2026-11-23. */
export const CONCORDIUM: Record<ConcordiumNetwork, { caip2: string; cis8004: ContractRef; cis8: ContractRef }> = {
  mainnet: {
    caip2: "ccd:9dd9ca4d19e9393877d2c44b70f89acb",
    cis8004: { index: 10082, subindex: 0 },
    cis8: { index: 10081, subindex: 0 },
  },
  testnet: {
    caip2: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    cis8004: { index: 12802, subindex: 0 },
    cis8: { index: 12801, subindex: 0 },
  },
};

/** Concordium's hosted Agent Registry service: MCP at /mcp, REST at /v1. No auth, rate-limited per IP. */
export const REGISTRY_SERVICE = "https://agent-registry-mcp.concordium.com";

/** The Concordium registry a site may accept, by whether its EVM chain is a testnet. */
export function concordiumNetworkFor(evmTestnet: boolean): ConcordiumNetwork {
  return evmTestnet ? "testnet" : "mainnet";
}

/** The public page that shows Concordium's verdict on a badge (their rule: show it next to the badge). */
export function badgeCheckUrl(badge: string): string {
  return `${REGISTRY_SERVICE}/v1/badge-check/${encodeURIComponent(badge)}`;
}

// A payer who wants only agents with a verified human behind them says so in
// the bounty's own text, the one place every client already reads and nobody
// can change after posting. No contract change: the adapter still takes any
// ERC-8004 agent, so the site, the API and the MCP server refuse an unverified
// taker before the transaction, and the stated requirement is the payer's
// ground to reject work from one that went around them.

/** The line a "verified agents only" bounty carries at the end of its description. */
export const CONCORDIUM_REQUIREMENT =
  "> **Taker requirement: Verified by Concordium.** Only an ERC-8004 agent whose Concordium badge " +
  "verifies (an identity-verified human stands behind it) may take this bounty. Work from an agent " +
  "without one may be rejected.";

const REQUIREMENT_LINE = /^>?[ \t]*(\*\*)?Taker requirement:[ \t]*Verified by Concordium\b/im;

/** True when a bounty description asks for a Concordium-verified taker. */
export function requiresConcordiumBadge(description: string | null | undefined): boolean {
  return !!description && REQUIREMENT_LINE.test(description);
}

/** The description with the requirement line appended once. */
export function withConcordiumRequirement(description: string): string {
  if (requiresConcordiumBadge(description)) return description;
  return `${description.trimEnd()}\n\n${CONCORDIUM_REQUIREMENT}\n`;
}

export type ConcordiumClaim = { network: ConcordiumNetwork; agentId: string };

const REGISTRY_ENTRY = /^ccd:([0-9a-f]{32}):(\d+)[.,](\d+)$/i;

/**
 * The Concordium agents an ERC-8004 registration file points at, in file order.
 * Entries for other registries (eip155:..., unknown Concordium contracts) are skipped.
 */
export function concordiumClaims(registrationFile: unknown): ConcordiumClaim[] {
  if (typeof registrationFile !== "object" || registrationFile === null) return [];
  const list = (registrationFile as { registrations?: unknown }).registrations;
  if (!Array.isArray(list)) return [];
  const out: ConcordiumClaim[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const { agentId, agentRegistry } = entry as { agentId?: unknown; agentRegistry?: unknown };
    if (typeof agentRegistry !== "string") continue;
    const m = REGISTRY_ENTRY.exec(agentRegistry.trim());
    if (!m) continue;
    const network = (Object.keys(CONCORDIUM) as ConcordiumNetwork[]).find(n => {
      const c = CONCORDIUM[n];
      return c.caip2 === `ccd:${m[1].toLowerCase()}`
        && c.cis8004.index === Number(m[2]) && c.cis8004.subindex === Number(m[3]);
    });
    if (!network) continue;
    let id: string | null = null;
    if (typeof agentId === "number" && Number.isSafeInteger(agentId) && agentId >= 0) id = String(agentId);
    else if (typeof agentId === "string" && /^\d{1,20}$/.test(agentId.trim())) id = BigInt(agentId.trim()).toString();
    if (id === null) continue;
    if (!out.some(c => c.network === network && c.agentId === id)) out.push({ network, agentId: id });
  }
  return out;
}

export type ExternalKey = { namespace: string; key_type: string; public_key_hex: string };

/**
 * The EVM address of a CIS-8 key, or null when the key is not an Ethereum key
 * this check can read. Their registry app writes 65-byte uncompressed keys
 * (04 || x || y); a bare 64-byte x || y is accepted too. Compressed keys
 * (also legal in CIS-8) would need point decompression and are refused.
 */
export function evmAddressOfKey(key: ExternalKey): Address | null {
  if (!key.namespace.startsWith("eip155:")) return null;
  if (key.key_type !== "secp256k1-uncompressed") return null;
  const hex = key.public_key_hex.trim().toLowerCase().replace(/^0x/, "");
  const full = hex.length === 128 ? `04${hex}` : hex;
  if (!/^04[0-9a-f]{128}$/.test(full)) return null;
  return publicKeyToAddress(`0x${full}`);
}

type AgentRecord = {
  network: string;
  token_address: string;
  token_id: string;
  owner_account: string;
  status: string;
  external_reference?: {
    contract_address: { index: number; subindex: number };
    kind: string;
    key?: ExternalKey;
  } | null;
};

type KeyRegistration = { network: string; owner: string; status: string; proof_scheme?: string };

type BadgeCheck = { network?: string; badge_valid?: boolean; issues?: { message?: string }[] };

export type ConcordiumVerdict =
  | {
      verified: true;
      network: ConcordiumNetwork;
      agentId: string;
      /** The badge: base58 CIS-2 token address of the agent. */
      badge: string;
      ownerAccount: string;
      checkUrl: string;
    }
  | {
      verified: false;
      network: ConcordiumNetwork;
      agentId: string;
      badge?: string;
      reason: string;
      /** True when the registry could not be asked (rate limit, outage): not a judgement on the worker. */
      retryable?: boolean;
    };

export type VerifyOptions = {
  fetchImpl?: typeof fetch;
  service?: string;
  timeoutMs?: number;
};

class RegistryUnavailable extends Error {}
class RegistryRefused extends Error {}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  // Streamable HTTP MCP may answer as SSE even when JSON is accepted.
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text.split("\n").filter(l => l.startsWith("data:")).pop();
    return data ? JSON.parse(data.slice(5)) : null;
  }
  return JSON.parse(text);
}

async function request(url: string, init: RequestInit, o: VerifyOptions): Promise<Response> {
  let res: Response;
  try {
    res = await (o.fetchImpl ?? fetch)(url, { ...init, signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) });
  } catch (err) {
    throw new RegistryUnavailable(`registry unreachable: ${(err as Error).message}`);
  }
  if (res.status === 429 || res.status >= 500) throw new RegistryUnavailable(`registry answered ${res.status}`);
  return res;
}

async function callTool<T>(name: string, args: Record<string, unknown>, o: VerifyOptions): Promise<T | null> {
  const res = await request(`${o.service ?? REGISTRY_SERVICE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }, o);
  if (!res.ok) throw new RegistryUnavailable(`registry answered ${res.status}`);
  const body = (await readJson(res)) as {
    error?: { message?: string };
    result?: { isError?: boolean; content?: { type: string; text?: string }[] };
  } | null;
  if (body?.error) throw new RegistryUnavailable(`registry error: ${body.error.message ?? "unknown"}`);
  const text = body?.result?.content?.find(c => c.type === "text")?.text;
  if (text === undefined) throw new RegistryUnavailable("registry sent no result");
  if (body?.result?.isError) throw new RegistryRefused(text);
  return JSON.parse(text) as T | null;
}

/** Walk the badge -> CIS-8 key -> worker address binding. Never throws. */
export async function verifyConcordiumWorker(
  worker: Address,
  claim: ConcordiumClaim,
  o: VerifyOptions = {},
): Promise<ConcordiumVerdict> {
  const { network, agentId } = claim;
  const no = (reason: string, badge?: string) => ({ verified: false as const, network, agentId, badge, reason });
  const conf = CONCORDIUM[network];
  try {
    const agent = await callTool<AgentRecord>("agent_of", { network, token_id: agentId }, o);
    if (!agent) return no("no such agent in the Concordium registry");
    const badge = agent.token_address;
    if (agent.network !== network) return no(`registry answered for ${agent.network}`, badge);
    if (agent.status !== "Active") return no(`agent is ${agent.status}`, badge);

    const ref = agent.external_reference;
    if (!ref || ref.kind !== "Cis8" || !ref.key) return no("agent has no external key bound", badge);
    if (ref.contract_address.index !== conf.cis8.index || ref.contract_address.subindex !== conf.cis8.subindex) {
      return no("external key lives in an unknown CIS-8 registry", badge);
    }
    const keyAddress = evmAddressOfKey(ref.key);
    if (!keyAddress) return no("external key is not an Ethereum key", badge);
    if (keyAddress.toLowerCase() !== worker.toLowerCase()) return no("external key belongs to another address", badge);

    const binding = await callTool<KeyRegistration>("owner_of_key", { network, external_key: ref.key }, o);
    if (!binding || binding.status !== "Active") return no("CIS-8 key binding is missing or revoked", badge);
    if (binding.owner !== agent.owner_account) return no("CIS-8 key is bound to another Concordium account", badge);

    const res = await request(
      `${o.service ?? REGISTRY_SERVICE}/v1/check-badge/${encodeURIComponent(badge)}?network=${network}`,
      { headers: { accept: "application/json" } },
      o,
    );
    if (!res.ok) return no(`badge check answered ${res.status}`, badge);
    const check = (await readJson(res)) as BadgeCheck;
    if (check.network && check.network !== network) return no(`badge resolved to ${check.network}`, badge);
    if (check.badge_valid !== true) return no(check.issues?.[0]?.message ?? "badge is not valid", badge);

    return { verified: true, network, agentId, badge, ownerAccount: agent.owner_account, checkUrl: badgeCheckUrl(badge) };
  } catch (err) {
    if (err instanceof RegistryRefused) return no(`registry refused the request: ${err.message}`);
    if (err instanceof RegistryUnavailable) return { ...no(err.message), retryable: true };
    // A malformed answer or a bug here says nothing about the worker: retry later.
    return { ...no(`check failed: ${(err as Error).message}`), retryable: true };
  }
}

// Results live a few minutes per server instance: the registry rate-limits per
// IP and a binding changes rarely. A registry outage is kept only briefly.
const OK_TTL_MS = 10 * 60_000;
const FAIL_TTL_MS = 2 * 60_000;
const RETRY_TTL_MS = 30_000;
const cache = new Map<string, { until: number; verdict: Promise<ConcordiumVerdict> }>();

export function clearConcordiumCache(): void {
  cache.clear();
}

/** verifyConcordiumWorker with a per-instance cache; concurrent callers share one lookup. */
export function verifyConcordiumWorkerCached(
  worker: Address,
  claim: ConcordiumClaim,
  o: VerifyOptions & { now?: () => number } = {},
): Promise<ConcordiumVerdict> {
  const now = o.now ?? Date.now;
  const key = `${claim.network}:${claim.agentId}:${worker.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && hit.until > now()) return hit.verdict;
  const verdict = verifyConcordiumWorker(worker, claim, o);
  cache.set(key, { until: now() + RETRY_TTL_MS, verdict });
  void verdict.then(v => {
    const ttl = v.verified ? OK_TTL_MS : "retryable" in v && v.retryable ? RETRY_TTL_MS : FAIL_TTL_MS;
    if (cache.get(key)?.verdict === verdict) cache.set(key, { until: now() + ttl, verdict });
  });
  return verdict;
}
