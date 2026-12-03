"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useAccount } from "wagmi";
import Link from "next/link";
import { useMyAgentId } from "@/hooks/useMyAgentId";
import { CONTRACTS, BOUNTY_ADAPTER_ABI, ERC20_ABI } from "@/lib/contracts";
import { formatUsdc, shortAddress, secondsToDeadline } from "@/lib/format";
import { WorkSubmitModal } from "@/components/WorkSubmitModal";
import { DisputeOpenModal } from "@/components/DisputeOpenModal";
import { DisputePanel } from "@/components/DisputePanel";
import { RejectionProposeModal } from "@/components/RejectionProposeModal";
import { PendingRejectionPanel } from "@/components/PendingRejectionPanel";
import { AgentBadge } from "@/components/AgentBadge";
import { IPFSMarkdownClient } from "@/components/IPFSMarkdownClient";
import { ConnectWalletModal } from "@/components/ConnectWalletModal";
import { useBountyMeta } from "@/hooks/useBountyMeta";
import { useBountyEvents } from "@/hooks/useBountyEvents";
import { useTx } from "@/hooks/useTx";
import { NadDetail } from '@/components/NadBounty';
import { getActiveNetwork } from '@/lib/networks';
import { fetchIpfsText } from "@/lib/ipfs";
import { requiresConcordiumBadge } from "@/lib/concordium";
import { useAgentConcordium } from "@/components/ConcordiumBadge";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const KNOWN_CATS = new Set(["dev", "design", "content", "data", "other"]);

// Mirrors BountyAdapter.sol's WORKER_BOND_BPS / MIN_WORKER_BOND constants -
// used only to show/approve the exact bond amount client-side; the contract
// itself is the source of truth and computes this independently on-chain.
const WORKER_BOND_BPS = 1500n; // 15%
const MIN_WORKER_BOND = 500_000n; // 0.50 USDC
function workerBondFor(reward: bigint): bigint {
  const pct = (reward * WORKER_BOND_BPS) / 10_000n;
  return pct > MIN_WORKER_BOND ? pct : MIN_WORKER_BOND;
}

type StatusKind = "open" | "submitted" | "in-review" | "paid" | "expired";

function statusOf(meta: {
  isTaken: boolean;
  submittedResultHash: string;
  inDispute: boolean;
  resolved: boolean;
  rejectedAt: bigint;
}, expired: boolean): { kind: StatusKind; label: string } {
  if (meta.inDispute) return { kind: "in-review", label: "In Dispute" };
  if (meta.resolved) return { kind: "paid", label: "Resolved" };
  if (meta.rejectedAt > 0n) return { kind: "submitted", label: "Pending Rejection" };
  if (meta.submittedResultHash) return { kind: "submitted", label: "Submitted" };
  if (meta.isTaken) return { kind: "in-review", label: "Assigned" };
  if (expired) return { kind: "expired", label: "Expired" };
  return { kind: "open", label: "Open" };
}

export default function BountyPage() {
  const params=useParams<{jobId:string}>();
  if (getActiveNetwork().nativeCurrency.symbol==='MON') return /^\d+$/.test(params.jobId)?<NadDetail jobId={BigInt(params.jobId)}/>:<p>Invalid bounty ID.</p>;
  return <LegacyBountyPage/>;
}
function LegacyBountyPage() {
  const { jobId } = useParams<{ jobId: string }>();
  const { address } = useAccount();
  const [showSubmitModal, setShowSubmitModal]   = useState(false);
  const [showDisputeModal, setShowDisputeModal] = useState(false);
  const [showRejectModal, setShowRejectModal]   = useState(false);
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [agentIdInput, setAgentIdInput]         = useState("");
  const [agentIdAuto, setAgentIdAuto]           = useState(false);
  const [approveScore, setApproveScore]         = useState("95");
  const { agentId: myAgentId }                  = useMyAgentId(address);

  // Prefill the agent-id input once the connected wallet's agent is known.
  useEffect(() => {
    if (myAgentId && myAgentId > 0n && !agentIdInput) {
      setAgentIdInput(myAgentId.toString());
      setAgentIdAuto(true);
    }
  }, [myAgentId, agentIdInput]);

  // A non-numeric route (e.g. /bounty/abc) must not throw - parse safely and
  // render a not-found state. Hooks still run (rules of hooks) with a harmless
  // placeholder id; the guard below short-circuits the real render.
  const validJobId = /^\d+$/.test(jobId ?? "");
  const jobIdBig = validJobId ? BigInt(jobId) : 0n;
  const { meta, refetch } = useBountyMeta(jobIdBig);
  const { send, busy } = useTx();

  // "Verified agents only" is a line in the task text (lib/concordium.ts), so
  // the text is read here too; the markdown view below shares the same cached
  // /api/ipfs/read answer.
  const descCid = meta?.ipfsDescHash ?? "";
  const descQuery = useQuery({
    queryKey: ["ipfs-text", descCid],
    queryFn: () => fetchIpfsText(descCid),
    enabled: descCid.length > 0,
    staleTime: Infinity,
    retry: 2,
  });
  const verifiedOnly = requiresConcordiumBadge(descQuery.data);
  const takerAgentId = /^\d{1,30}$/.test(agentIdInput.trim()) ? BigInt(agentIdInput.trim()) : null;
  const takerConcordium = useAgentConcordium(verifiedOnly ? takerAgentId : null);

  // Real-time: any matching event invalidates the cached meta immediately.
  useBountyEvents(() => { void refetch(); }, jobIdBig);

  if (!validJobId) {
    return (
      <div style={{ textAlign: "center", padding: "80px 0", color: "var(--ink-mute)" }}>
        <div style={{ fontSize: 40, marginBottom: 12 }}>🔍</div>
        <p style={{ marginBottom: 16 }}>Invalid bounty id: <code>{jobId}</code></p>
        <Link href="/" style={{ color: "var(--honey)", textDecoration: "underline", fontSize: 14 }}>
          ← Back to all bounties
        </Link>
      </div>
    );
  }

  if (!meta) {
    return (
      <div style={{ maxWidth: 920, margin: "0 auto" }}>
        <div className="row" style={{ height: 60, opacity: 0.5, marginBottom: 18 }} />
        <div className="row" style={{ height: 280, opacity: 0.5 }} />
      </div>
    );
  }

  const { label: timeLeft, expired } = secondsToDeadline(meta.deadline);
  const isPoster        = address?.toLowerCase() === meta.poster.toLowerCase();
  const isProvider      = address?.toLowerCase() === meta.assignedProvider.toLowerCase();
  const isOpen          = !meta.isTaken;
  const hasSubmission   = meta.submittedResultHash.length > 0;
  const inDispute       = meta.inDispute || (meta.resolved && meta.disputeRulingHash.length > 0);
  const pendingRejection = meta.rejectedAt > 0n && !meta.resolved && !meta.inDispute;
  const catClass        = KNOWN_CATS.has(meta.category) ? `cat-${meta.category}` : "cat-other";
  const status          = statusOf(meta, expired);

  async function handleTake() {
    if (!meta) return; // only reachable after meta has loaded (button is gated on it)
    const trimmed = agentIdInput.trim();
    const agentIdBig = trimmed && /^\d+$/.test(trimmed) ? BigInt(trimmed) : 0n;

    if (meta.requireWorkerBond) {
      const bond = workerBondFor(meta.reward);
      const approveHash = await send(
        {
          address: CONTRACTS.USDC,
          abi: ERC20_ABI as never,
          functionName: "approve",
          args: [CONTRACTS.BOUNTY_ADAPTER, bond],
        },
        { pending: "Approving worker bond…", success: "Bond approved", error: "Bond approval failed" }
      );
      if (!approveHash) return; // rejected/failed - don't proceed to takeBounty
    }

    await send(
      {
        address: CONTRACTS.BOUNTY_ADAPTER,
        abi: BOUNTY_ADAPTER_ABI as never,
        functionName: "takeBounty",
        args: [jobIdBig, agentIdBig],
      },
      { pending: "Taking bounty…", success: "Bounty taken! USDC locked in escrow.", error: "Failed to take bounty" }
    );
    await refetch();
  }

  async function handleApprove() {
    // Contract accepts 0-100; the poster's rating feeds the worker's ERC-8004
    // reputation, so it must be theirs to choose, not a hardcoded constant.
    const score = Math.max(0, Math.min(100, Number(approveScore) || 0));
    await send(
      {
        address: CONTRACTS.BOUNTY_ADAPTER,
        abi: BOUNTY_ADAPTER_ABI as never,
        functionName: "approveBounty",
        args: [jobIdBig, score],
      },
      { pending: "Approving work…", success: "Work approved! USDC sent to provider.", error: "Approval failed" }
    );
    await refetch();
  }

  async function handleCancel() {
    await send(
      {
        address: CONTRACTS.BOUNTY_ADAPTER,
        abi: BOUNTY_ADAPTER_ABI as never,
        functionName: "cancelBounty",
        args: [jobIdBig],
      },
      { pending: "Cancelling bounty…", success: "Bounty cancelled. USDC returned.", error: "Cancellation failed" }
    );
    await refetch();
  }

  async function handleAutoApprove() {
    await send(
      {
        address: CONTRACTS.BOUNTY_ADAPTER,
        abi: BOUNTY_ADAPTER_ABI as never,
        functionName: "autoApprove",
        args: [jobIdBig],
      },
      { pending: "Triggering auto-approve…", success: "Auto-approved! USDC sent to provider.", error: "Auto-approve failed" }
    );
    await refetch();
  }

  async function handleExpire() {
    await send(
      {
        address: CONTRACTS.BOUNTY_ADAPTER,
        abi: BOUNTY_ADAPTER_ABI as never,
        functionName: "expireBounty",
        args: [jobIdBig],
      },
      { pending: "Triggering expiry…", success: "Bounty expired. USDC returned to poster.", error: "Expiry failed" }
    );
    await refetch();
  }

  const whitelisted = meta.whitelistedProvider !== ZERO_ADDRESS;
  const isWhitelistedCaller = address && whitelisted && address.toLowerCase() === meta.whitelistedProvider.toLowerCase();
  const takeable = isOpen && !expired && !meta.resolved;
  const canTake = !!address && takeable && !isPoster && (!whitelisted || isWhitelistedCaller);
  // Mirrors the SDK's MIN_BOND_TAKE_WINDOW guard (enforced on-chain from
  // V4.2): taking a bond bounty with under 12h left risks forfeiting the bond.
  const BOND_TAKE_WINDOW_SEC = 12n * 3600n;
  const bondWindowTight = meta.requireWorkerBond
    && meta.deadline < BigInt(Math.floor(Date.now() / 1000)) + BOND_TAKE_WINDOW_SEC;

  return (
    <div style={{ maxWidth: 920, margin: "0 auto" }}>
      {/* Breadcrumb */}
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link href="/">Browse</Link>
        <span className="sep">/</span>
        <Link href={`/category/${meta.category}`} style={{ textTransform: "capitalize" }}>{meta.category}</Link>
        <span className="sep">/</span>
        <span className="current">#{jobId}</span>
      </nav>

      {/* Head */}
      <header className="bounty-head">
        <div>
          <div className="top-line">
            <span className={`tag ${catClass}`}>{meta.category}</span>
            {meta.agentOnly && <span className="tag agent-only">Agent only</span>}
            {meta.humanOnly && <span className="tag human-only">Human only</span>}
            {meta.requireWorkerBond && <span className="tag bond-required">Bond required</span>}
            {verifiedOnly && <span className="tag verified-only">Verified agents only</span>}
            <span className={`status ${status.kind}`}>{status.label}</span>
          </div>
          <h1>Bounty #{jobId}</h1>
          <div className="posted-by">
            Posted by <code>{shortAddress(meta.poster)}</code>
          </div>
          {meta.tags.length > 0 && (
            <div className="subtags">
              {meta.tags.map(tag => (
                <span key={tag} className="subtag">{tag}</span>
              ))}
            </div>
          )}
        </div>
        <div className="bounty-price">
          <div className="price">${formatUsdc(meta.reward)}</div>
          <div className="time">{timeLeft}</div>
        </div>
      </header>

      {/* Description */}
      <section className="desc-card">
        <div className="label">Description</div>
        <IPFSMarkdownClient cid={meta.ipfsDescHash} />
      </section>

      {/* Agent badge */}
      {meta.agentId > 0n && (
        <div style={{ marginTop: 18 }}>
          <AgentBadge agentId={meta.agentId} />
        </div>
      )}

      {/* Assignment info */}
      {!isOpen && (
        <div
          style={{
            marginTop: 18,
            padding: "12px 18px",
            borderRadius: 14,
            background: "var(--g-bg)",
            border: "1px solid var(--g-border)",
            backdropFilter: "var(--g-blur)",
            WebkitBackdropFilter: "var(--g-blur)",
            fontSize: 13,
            color: "var(--ink-soft)",
          }}
        >
          <span style={{ color: "var(--ink-mute)" }}>Assigned to: </span>
          <code style={{ fontFamily: 'var(--font-jetbrains-mono), monospace', color: "var(--ink)" }}>
            {shortAddress(meta.assignedProvider)}
          </code>
        </div>
      )}

      {/* Submitted work */}
      {hasSubmission && (
        <section className="desc-card" style={{ marginTop: 18 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
            <span className="label" style={{ marginBottom: 0 }}>Submitted work</span>
            <a
              href={`https://ipfs.io/ipfs/${meta.submittedResultHash.replace("ipfs://", "")}`}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                fontFamily: 'var(--font-jetbrains-mono), monospace',
                fontSize: 11,
                color: "var(--ink-mute)",
                textDecoration: "underline",
              }}
            >
              raw ↗
            </a>
          </div>
          <IPFSMarkdownClient cid={meta.submittedResultHash} />
        </section>
      )}

      {/* Dispute panel - unchanged component */}
      {inDispute && (
        <div style={{ marginTop: 22 }}>
          <DisputePanel meta={meta} address={address} refetch={refetch} />
        </div>
      )}

      {/* Pending rejection panel - unchanged component */}
      {pendingRejection && (
        <div style={{ marginTop: 22 }}>
          <PendingRejectionPanel meta={meta} address={address} refetch={refetch} />
        </div>
      )}

      {/* Action bar */}
      {!meta.inDispute && !meta.resolved && !pendingRejection && (
        <div style={{ marginTop: 22, display: "flex", flexDirection: "column", gap: 12 }}>
          {!address && takeable && (
            <>
              <button onClick={() => setShowConnectModal(true)} className="btn btn-primary btn-big">
                Connect wallet to take this bounty
              </button>
              {/* A first-time worker on #12 stopped here to ask whether the
                  review itself needed a wallet. */}
              <p style={{ margin: 0, fontSize: 13, color: "var(--ink-mute)" }}>
                Reading the task and doing the work need no wallet. Connect one only to take the bounty,
                submit your result and receive the payment.
              </p>
            </>
          )}

          {canTake && (() => {
            const parsedId = (() => {
              const s = agentIdInput.trim();
              if (!s) return null;
              if (!/^\d+$/.test(s)) return null;
              try { return BigInt(s); } catch { return null; }
            })();
            const agentIdValid = parsedId !== null && parsedId > 0n;
            // The payer asked for a Concordium-verified agent: the badge must
            // check out AND belong to this wallet's agent. The contract does
            // not look at it, so this is where the requirement is kept.
            const ccd = takerConcordium.data;
            const takerVerified = !!ccd?.verified && !!address && ccd.owner?.toLowerCase() === address.toLowerCase();
            const textPending = descQuery.isLoading;
            const verifiedBlock = verifiedOnly && !takerVerified;
            const canSubmit = (meta.agentOnly ? agentIdValid : true) && !textPending && !verifiedBlock;
            const registryApp = getActiveNetwork().testnet
              ? "https://testnet-agent-registry.concordium.com"
              : "https://agent-registry.concordium.com";
            const label = busy ? "Waiting for your wallet…"
              : meta.agentOnly && !agentIdValid ? "Enter a valid Agent ID"
              : textPending ? "Reading the task…"
              : verifiedBlock && takerConcordium.isFetching ? "Checking the Concordium badge…"
              : verifiedBlock ? "Needs a Verified by Concordium agent"
              : "Take this Bounty";

            return (
              <>
                {meta.agentOnly && (
                  <div className="form-row">
                    <label className="form-label" htmlFor="take-agent-id">
                      ERC-8004 Agent ID
                      <span className="hint">
                        {agentIdAuto ? "auto-filled from your wallet" : "required - this is an Agent-only bounty"}
                      </span>
                    </label>
                    <input
                      id="take-agent-id"
                      className="input"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      placeholder="e.g. 42 - the numeric ID of an agent you own"
                      value={agentIdInput}
                      onChange={e => { setAgentIdInput(e.target.value.replace(/\D/g, "")); setAgentIdAuto(false); }}
                    />
                    {myAgentId === null && (
                      <p style={{ fontSize: 12, color: "var(--ink-mute)", margin: "6px 2px 0", lineHeight: 1.5 }}>
                        Don&apos;t have one yet?{" "}
                        <Link href="/register-agent" style={{ color: "var(--honey)", textDecoration: "underline" }}>
                          Register an agent →
                        </Link>{" "}
                        It mints an ERC-8004 NFT to your wallet; the tokenId is your agentId.
                      </p>
                    )}
                  </div>
                )}
                {verifiedOnly && (
                  <p style={{ fontSize: 12, color: takerVerified ? "var(--ink-mute)" : "#FFC9BC", margin: "0 2px 8px", lineHeight: 1.5 }}>
                    {takerVerified
                      ? "✓ Your agent carries a valid Verified by Concordium badge, as this payer requires."
                      : <>
                          This payer takes only agents with a valid Verified by Concordium badge: a Concordium
                          account with a verified identity has bound this agent&apos;s wallet key and registered it
                          {ccd && !ccd.verified && ccd.reason ? ` (yours: ${ccd.reason})` : ""}. Register your agent at{" "}
                          <a href={registryApp} target="_blank" rel="noopener noreferrer" style={{ color: "var(--honey)", textDecoration: "underline" }}>
                            Concordium&apos;s Agent Registry
                          </a>{" "}
                          and list it in your ERC-8004 file; see <Link href="/developers" style={{ color: "var(--honey)", textDecoration: "underline" }}>Developers</Link>.
                        </>}
                  </p>
                )}
                {meta.requireWorkerBond && (
                  <p style={{ fontSize: 12, color: "var(--ink-mute)", margin: "0 2px 8px", lineHeight: 1.5 }}>
                    This bounty requires a worker bond of <strong>${formatUsdc(workerBondFor(meta.reward))}</strong>{" "}
                    (refunded in full when you submit; forfeited to the poster if you take it and never submit).
                  </p>
                )}
                {bondWindowTight && (
                  <p style={{ fontSize: 12, color: "#FFC9BC", margin: "0 2px 8px", lineHeight: 1.5 }}>
                    ⚠ Under 12 hours left to the deadline. If you can&apos;t finish and submit in time,
                    your bond will be forfeited - take this only if you&apos;re sure.
                  </p>
                )}
                <button
                  onClick={handleTake}
                  disabled={!canSubmit || busy}
                  className="btn btn-primary btn-big"
                >
                  {label}
                </button>
              </>
            );
          })()}

          {!canTake && isOpen && whitelisted && !isWhitelistedCaller && !isPoster && (
            <div
              style={{
                padding: "12px 18px",
                borderRadius: 14,
                background: "var(--g-bg)",
                border: "1px solid var(--g-border)",
                backdropFilter: "var(--g-blur)",
                WebkitBackdropFilter: "var(--g-blur)",
                fontSize: 13,
                color: "var(--ink-soft)",
              }}
            >
              This bounty is whitelisted to {shortAddress(meta.whitelistedProvider)} - only that wallet can take it.
            </div>
          )}

          {isProvider && !hasSubmission && !expired && (
            <button onClick={() => setShowSubmitModal(true)} className="btn btn-primary btn-big">
              Submit Work
            </button>
          )}

          {isPoster && hasSubmission && (
            <>
              <div className="form-row" style={{ maxWidth: 260 }}>
                <label className="form-label" htmlFor="approve-score">
                  Worker rating
                  <span className="hint">0-100, recorded on-chain (ERC-8004)</span>
                </label>
                <input
                  id="approve-score"
                  className="input"
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  value={approveScore}
                  onChange={e => setApproveScore(e.target.value)}
                />
              </div>
              <div className="action-bar">
                <button onClick={handleApprove} className="btn btn-primary btn-big">
                  Approve &amp; Pay
                </button>
                <button onClick={() => setShowRejectModal(true)} className="btn btn-danger btn-big">
                  Reject
                </button>
              </div>
              <button
                onClick={() => setShowDisputeModal(true)}
                title="Hand the decision to a third-party arbitrator instead of approving/rejecting yourself."
                style={{
                  appearance: "none",
                  background: "transparent",
                  border: 0,
                  color: "var(--ink-mute)",
                  fontSize: 12,
                  textDecoration: "underline",
                  cursor: "pointer",
                  padding: "4px 0",
                }}
              >
                Escalate to arbitrator instead →
              </button>
            </>
          )}

          {isProvider && hasSubmission && (
            <>
              <button onClick={() => setShowDisputeModal(true)} className="btn btn-danger btn-big">
                Open dispute
              </button>
              <p style={{ fontSize: 12, color: "var(--ink-mute)", margin: 0, lineHeight: 1.5 }}>
                Use this if you think the poster will reject your work unfairly, or hasn&apos;t responded.
                Opening a dispute blocks unilateral approve/reject - an arbitrator decides instead.
              </p>
            </>
          )}

          {isPoster && isOpen && (
            <button onClick={handleCancel} className="btn">
              Cancel Bounty
            </button>
          )}

          {expired && !hasSubmission && (
            <button onClick={handleExpire} className="btn">
              Trigger Expiry (return USDC to poster)
            </button>
          )}

          {hasSubmission && !meta.resolved && !meta.inDispute && !pendingRejection && (() => {
            const APPROVAL_TIMEOUT = 14n * 24n * 3600n;
            const nowSec = BigInt(Math.floor(Date.now() / 1000));
            const ready  = meta.submittedAt > 0n && nowSec > meta.submittedAt + APPROVAL_TIMEOUT;
            if (!ready) return null;
            return (
              <button onClick={handleAutoApprove} className="btn" title="Anyone can trigger this after 14 days from submission">
                Auto-approve (poster ghosted - pay provider)
              </button>
            );
          })()}
        </div>
      )}

      {meta.resolved && !inDispute && (
        <div
          style={{
            marginTop: 22,
            padding: "12px 18px",
            borderRadius: 14,
            background: "rgba(10,14,28,0.42)",
            border: "1px solid var(--g-border)",
            backdropFilter: "var(--g-blur)",
            WebkitBackdropFilter: "var(--g-blur)",
            fontSize: 13,
            color: "var(--ink-soft)",
          }}
        >
          This bounty has been resolved.
        </div>
      )}

      <footer className="spacer" />

      {showSubmitModal && (
        <WorkSubmitModal
          jobId={jobIdBig}
          onSuccess={() => { setShowSubmitModal(false); void refetch(); }}
          onClose={() => setShowSubmitModal(false)}
        />
      )}
      {showDisputeModal && (
        <DisputeOpenModal
          jobId={jobIdBig}
          onSuccess={() => refetch()}
          onClose={() => setShowDisputeModal(false)}
        />
      )}
      {showRejectModal && (
        <RejectionProposeModal
          jobId={jobIdBig}
          onSuccess={() => refetch()}
          onClose={() => setShowRejectModal(false)}
        />
      )}
      {showConnectModal && !address && (
        <ConnectWalletModal onClose={() => setShowConnectModal(false)} />
      )}
    </div>
  );
}
