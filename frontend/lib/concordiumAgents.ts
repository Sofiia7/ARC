import { parseAbi, type Address, type PublicClient } from "viem";
import {
  concordiumClaims,
  verifyConcordiumWorkerCached,
  type ConcordiumClaim,
  type ConcordiumNetwork,
  type ConcordiumVerdict,
} from "./concordium";

// Server side of "Verified by Concordium": read an ERC-8004 agent's own
// registration file from the identity registry and verify the Concordium
// agent it names (lib/concordium.ts). Used by /api/v1/agents/{id}/concordium
// and the `concordium` field of /api/v1/workers.

const REGISTRY_ABI = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
]);

/** ERC-8004 registration files are a few KB; this only bounds a hostile URI. */
const MAX_FILE_BYTES = 64 * 1024;
const FILE_TIMEOUT_MS = 6_000;

export type AgentFileDeps = {
  fetchImpl?: typeof fetch;
  /** Reads `<cid>[/path]` through the IPFS gateways; returns the bytes. */
  ipfs?: (cidPath: string) => Promise<ArrayBuffer>;
};

function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":")) return true; // IPv6 literal
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h); // IPv4 literal
}

async function readCapped(res: Response): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_FILE_BYTES) throw new Error("agent file too large");
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_FILE_BYTES) throw new Error("agent file too large");
  return buf;
}

/**
 * Fetch and parse an ERC-8004 registration file from its agent URI: ipfs://,
 * data: (JSON, plain or base64) or public https://. The URI is chosen by the
 * agent's owner, so https is held to public host names, no redirects and a
 * size cap: the server must not become a proxy into private addresses.
 */
export async function readAgentFile(uri: string, deps: AgentFileDeps = {}): Promise<unknown> {
  const u = uri.trim();
  let bytes: Uint8Array;
  if (u.startsWith("ipfs://")) {
    const path = u.slice("ipfs://".length).replace(/^ipfs\//, "");
    if (!/^[A-Za-z0-9]{20,100}(\/[A-Za-z0-9._\-/]{0,200})?$/.test(path)) throw new Error("malformed ipfs URI");
    if (!deps.ipfs) throw new Error("no IPFS reader");
    bytes = new Uint8Array(await deps.ipfs(path));
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("agent file too large");
  } else if (u.startsWith("data:")) {
    const comma = u.indexOf(",");
    if (comma < 0) throw new Error("malformed data URI");
    const head = u.slice(5, comma);
    const payload = u.slice(comma + 1);
    const text = head.endsWith(";base64")
      ? Buffer.from(payload, "base64").toString("utf8")
      : decodeURIComponent(payload);
    bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("agent file too large");
  } else if (u.startsWith("https://")) {
    const url = new URL(u);
    if (url.username || url.password || isPrivateHost(url.hostname)) throw new Error("agent URI host not allowed");
    const res = await (deps.fetchImpl ?? fetch)(url.toString(), {
      redirect: "error",
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`agent file answered ${res.status}`);
    bytes = await readCapped(res);
  } else {
    throw new Error("unsupported agent URI scheme");
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export type AgentConcordium = {
  agentId: string;
  network: ConcordiumNetwork;
  /** ownerOf(agentId) on the ERC-8004 registry: the address the Concordium key must match. */
  owner: Address | null;
  /** The agent's file names a Concordium agent on this site's network. */
  claimed: boolean;
  verdict: ConcordiumVerdict | null;
  /** The agent's own data could not be read (no such agent, RPC, file): not a verdict. */
  error?: string;
  /** The file names only Concordium agents of the other network (testnet badge on production, or back). */
  otherNetworkOnly?: boolean;
};

export type AgentConcordiumDeps = AgentFileDeps & {
  client: Pick<PublicClient, "readContract">;
  registry: Address;
  network: ConcordiumNetwork;
  verify?: (worker: Address, claim: ConcordiumClaim) => Promise<ConcordiumVerdict>;
};

/** At most this many Concordium entries of one file are tried; one valid entry is enough. */
const MAX_CLAIMS = 3;

export async function agentConcordium(agentId: bigint, deps: AgentConcordiumDeps): Promise<AgentConcordium> {
  const base = { agentId: agentId.toString(), network: deps.network, owner: null, claimed: false, verdict: null };
  let owner: Address;
  let uri: string;
  try {
    [owner, uri] = await Promise.all([
      deps.client.readContract({ address: deps.registry, abi: REGISTRY_ABI, functionName: "ownerOf", args: [agentId] }),
      deps.client.readContract({ address: deps.registry, abi: REGISTRY_ABI, functionName: "tokenURI", args: [agentId] }),
    ]) as [Address, string];
  } catch {
    return { ...base, error: "no ERC-8004 agent with this id, or the chain could not be read" };
  }
  if (!uri) return { ...base, owner };

  let file: unknown;
  try {
    file = await readAgentFile(uri, deps);
  } catch (err) {
    return { ...base, owner, error: `agent file unreadable: ${(err as Error).message}` };
  }
  const claims = concordiumClaims(file);
  const mine = claims.filter(c => c.network === deps.network);
  if (mine.length === 0) return { ...base, owner, otherNetworkOnly: claims.length > 0 || undefined };

  const verify = deps.verify ?? ((w: Address, c: ConcordiumClaim) => verifyConcordiumWorkerCached(w, c));
  let verdict: ConcordiumVerdict | null = null;
  for (const claim of mine.slice(0, MAX_CLAIMS)) {
    verdict = await verify(owner, claim);
    if (verdict.verified) break;
  }
  return { ...base, owner, claimed: true, verdict };
}

/** The public JSON shape of one agent's Concordium status (API and site badge). */
export function publicConcordium(a: AgentConcordium) {
  const v = a.verdict;
  return {
    agentId: a.agentId,
    concordiumNetwork: a.network,
    owner: a.owner,
    claimed: a.claimed,
    verified: v?.verified === true,
    badge: v?.badge ?? null,
    checkUrl: v?.verified ? v.checkUrl : null,
    concordiumAccount: v?.verified ? v.ownerAccount : null,
    reason: v && !v.verified ? v.reason : (a.error ?? null),
    retryable: Boolean(a.error) || (v !== null && !v.verified && v.retryable === true),
    ...(a.otherNetworkOnly ? { note: `Only a Concordium ${a.network === "mainnet" ? "testnet" : "mainnet"} badge is listed; this site accepts ${a.network} only.` } : {}),
  };
}

// The file read is the slow part (RPC plus an IPFS gateway); a few minutes per
// instance is fresh enough for a badge that changes when its owner re-registers.
const OK_TTL_MS = 5 * 60_000;
const ERROR_TTL_MS = 60_000;
const cache = new Map<string, { until: number; value: Promise<AgentConcordium> }>();

export function clearAgentConcordiumCache(): void {
  cache.clear();
}

export function agentConcordiumCached(
  agentId: bigint,
  deps: AgentConcordiumDeps & { now?: () => number },
): Promise<AgentConcordium> {
  const now = deps.now ?? Date.now;
  const key = `${deps.network}:${deps.registry.toLowerCase()}:${agentId}`;
  const hit = cache.get(key);
  if (hit && hit.until > now()) return hit.value;
  const value = agentConcordium(agentId, deps);
  cache.set(key, { until: now() + ERROR_TTL_MS, value });
  void value.then(v => {
    const retry = v.error || (v.verdict && !v.verdict.verified && v.verdict.retryable);
    if (cache.get(key)?.value === value) cache.set(key, { until: now() + (retry ? ERROR_TTL_MS : OK_TTL_MS), value });
  });
  return value;
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}
