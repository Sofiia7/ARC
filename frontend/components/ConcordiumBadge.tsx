"use client";

import { useQuery } from "@tanstack/react-query";

// "Verified by Concordium" next to an ERC-8004 agent. The server walks the
// binding (lib/concordium.ts); this only shows the verdict. Concordium's rule
// for the badge: always show the badge string with a link to its check.

type Status = {
  claimed: boolean;
  verified: boolean;
  badge: string | null;
  checkUrl: string | null;
  concordiumNetwork: "mainnet" | "testnet";
  reason: string | null;
  retryable: boolean;
};

export function ConcordiumBadge({ agentId }: { agentId: bigint }) {
  const { data } = useQuery({
    queryKey: ["concordium", agentId.toString()],
    queryFn: async (): Promise<Status | null> => {
      const res = await fetch(`/api/v1/agents/${agentId.toString()}/concordium`);
      return res.ok ? ((await res.json()) as Status) : null;
    },
    enabled: agentId > 0n,
    staleTime: 5 * 60_000,
    retry: 1,
  });

  if (!data?.claimed) return null;

  if (data.verified && data.badge && data.checkUrl) {
    return (
      <div className="ccd-badge">
        <a
          className="ccd-badge-pill"
          href={data.checkUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="A Concordium account with a verified identity has bound this agent's wallet key (CIS-8) and registered the agent (CIS-8004). Click to see Concordium's own check."
        >
          <span aria-hidden="true">✓</span> Verified by Concordium
          {data.concordiumNetwork === "testnet" && <span className="ccd-badge-net">testnet</span>}
        </a>
        <code className="ccd-badge-id">{data.badge}</code>
      </div>
    );
  }

  if (data.retryable) return null;
  return (
    <div className="ccd-badge ccd-badge-off" title={data.reason ?? undefined}>
      Concordium badge listed but not verified{data.reason ? `: ${data.reason}` : ""}
    </div>
  );
}
