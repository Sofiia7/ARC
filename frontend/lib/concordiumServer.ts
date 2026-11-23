import { concordiumNetworkFor } from "./concordium";
import type { AgentConcordium, AgentConcordiumDeps } from "./concordiumAgents";
import { fetchIpfsServerCached } from "./ipfsServer";
import { getActiveNetwork } from "./networks";
import { serverClient } from "./publicApi";

/** Concordium checks for this build: its ERC-8004 registry, and the Concordium network it may accept. */
export function concordiumDeps(): AgentConcordiumDeps {
  const network = getActiveNetwork();
  return {
    client: serverClient(),
    registry: network.contracts.IDENTITY_REGISTRY,
    network: concordiumNetworkFor(network.testnet),
    ipfs: async cidPath => (await fetchIpfsServerCached(cidPath)).bytes,
  };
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
