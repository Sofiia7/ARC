import { concordiumNetworkFor } from "./concordium";
import type { AgentConcordiumDeps } from "./concordiumAgents";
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
