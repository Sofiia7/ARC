/**
 * Telegram alerts for the bounty boards: ArcBounty on Arc mainnet and BaseBounty on
 * Base mainnet (NETWORK=arc-mainnet | base-mainnet, one run per network).
 * .github/workflows/arc-telegram-notify.yml runs both every 10 minutes: new
 * bounties, takes, submitted work (the event a human has to act on, with the
 * payout command), rejections, disputes, payouts.
 *
 * Why it exists: on launch day an outside agent delivered four jobs, posted a
 * bounty asking a human to chase us for the payout twenty minutes after its first
 * delivery, and was paid nine hours later, when we woke up.
 *
 * State is one number, the last block already reported, kept in STATE_FILE
 * between runs (the workflow carries it in the Actions cache). With no state the
 * run starts ~25 minutes back, so history is never replayed into the chat.
 * GitHub starts the "every 10 minutes" runs hours apart (since late November
 * often once a day), so a run reads the whole backlog, oldest first, for up to
 * READ_BUDGET_S seconds, and a later run picks up whatever is left: a late run
 * delays alerts and does not drop them. Only a backlog older than maxBacklog
 * (what the RPC still serves, ~2 days) is skipped, with a note.
 *
 * Env: TG_BOT_TOKEN and TG_BOT_CHAT (without them it reports nothing and keeps
 * its state), NETWORK (default arc-mainnet), STATE_FILE (default
 * .notify-state/<network>.json), ARC_MAINNET_RPC_URL, BASE_MAINNET_RPC_URL,
 * READ_BUDGET_S (default 300).
 *
 * Local dry run, prints instead of sending and saves no state:
 *   node scripts/arc-telegram-notify.mjs --dry-run --from-block 21153190
 *   NETWORK=base-mainnet node scripts/arc-telegram-notify.mjs --dry-run --from-block <block>
 */
import { createPublicClient, fallback, http, parseAbi, formatUnits } from "viem";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Our own poster wallet per chain: its submissions come with the payout command.
const NETWORKS = {
  "arc-mainnet": {
    brand: "ArcBounty",
    adapter: "0x73c617e808ED5c7Ca41413DFC6EE940dDcBb0b8D",
    poster: "0xde427f3967cc7a0bf7a9f891195760ccffc82eda",
    rpcs: [process.env.ARC_MAINNET_RPC_URL, "https://rpc.blockdaemon.mainnet.arc.io"],
    site: "https://arcbounty.app",
    tx: "https://arcexplorer.org/tx/",
    chunk: 90_000n, // Blockdaemon serves eth_getLogs up to 100k blocks
    minChunk: 90_000n, // one RPC, nothing smaller to fall back to
    pauseMs: 0, // ~2 days is 4 requests
    firstRunLookback: 3_000n, // ~25 minutes at ~2 blocks a second
    // Blockdaemon prunes logs and the window moves: 360,000 blocks back served
    // on 2026-11-12, only 268,750 (~38 hours) on 2026-12-05; older blocks get
    // "pruned history unavailable". A run that meets it skips to the oldest
    // block still served (oldestServed), so this is only the outer limit.
    maxBacklog: 360_000n,
    payCommand: () => "cd /d C:\\Server\\ARC\\scripts && npx tsx review-mainnet-submissions.ts",
  },
  "base-mainnet": {
    brand: "BaseBounty",
    adapter: "0x32c215908a46Eb5D34e4E5146c99891eD3014Fee", // V4.7 since 2026-09-28 (V4.6 was 0x9b0B…4c2c)
    poster: "0x6abc2b575ec66701c17dad96dda97f22b837849e",
    // Two public endpoints: base.org rate-limits a catch-up burst and
    // publicnode takes over, but only for recent blocks: since 2026-10-05 it
    // answers "Archive requests require a personal token" further back than
    // a few hours (5,000 blocks served, 20,000 refused, checked 2026-10-06).
    rpcs: [process.env.BASE_MAINNET_RPC_URL, "https://mainnet.base.org", "https://base-rpc.publicnode.com"],
    site: "https://basebounty.app",
    tx: "https://basescan.org/tx/",
    // The configured RPC (BASE_ALERTS_RPC_URL, Tenderly) serves eth_getLogs up
    // to 1,000 blocks and refuses 2,000 with -32602 (checked from a GitHub
    // runner on 2026-12-05). mainnet.base.org takes only "a 500 range"
    // (toBlock - fromBlock <= 500) since 2026-10-05, so a range that fails on
    // every RPC is read again as two halves of minChunk.
    chunk: 1_000n,
    minChunk: 500n,
    // Tenderly answers 429 to back-to-back calls; with 100 ms between them it
    // took 60 of 60 (2026-12-05). A full 2-day backlog is 864 calls, ~3-4 min.
    pauseMs: 150,
    // Base moved from 2 s to 0.2 s blocks on 2026-11-05 (~17:58 UTC; measured
    // from block timestamps: 5 blocks a second). Counted in blocks on purpose:
    // this is what getLogs takes. If Base changes its block time again, redo
    // these. Until 2026-12-05 a run read at most 144,000 blocks (~8 hours);
    // when GitHub went down to about one run a day the backlog reached
    // maxBacklog on 2026-12-04 and two runs skipped ~27 hours of blocks (no
    // adapter logs in them, checked). A run now reads the whole backlog.
    firstRunLookback: 9_000n, // ~30 minutes at 0.2 s blocks
    // ~2 days, as on Arc; Tenderly served 4-day-old logs on 2026-12-05.
    maxBacklog: 864_000n,
    payCommand: jobId => `cd /d C:\\Server\\ARC\\scripts && set "ARC_NETWORK=base-mainnet" && set "ALLOW_MAINNET=yes" && npx tsx --env-file=..\\.env approve-bounty.ts ${jobId} 95`,
  },
};
const NETWORK = process.env.NETWORK?.trim() || "arc-mainnet";
const net = NETWORKS[NETWORK];
if (!net) throw new Error(`NETWORK must be one of ${Object.keys(NETWORKS).join(", ")}, got "${NETWORK}"`);
const GATEWAYS = ["https://dweb.link/ipfs/", "https://gateway.pinata.cloud/ipfs/", "https://w3s.link/ipfs/"];
const APPROVAL_TIMEOUT_S = 14 * 86_400;

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const fromArg = args.includes("--from-block") ? BigInt(args[args.indexOf("--from-block") + 1]) : null;
const STATE_FILE = process.env.STATE_FILE || `.notify-state/${NETWORK}.json`;
const TOKEN = process.env.TG_BOT_TOKEN?.trim();
const CHAT = process.env.TG_BOT_CHAT?.trim();
// Time for reading logs per run; the workflow job has 15 minutes for both networks.
const READ_BUDGET_MS = Number(process.env.READ_BUDGET_S || 300) * 1000;

const EVENTS = parseAbi([
  "event BountyCreated(uint256 indexed jobId, address indexed poster, uint256 reward, string category, uint256 deadline)",
  "event BountyTaken(uint256 indexed jobId, address indexed provider, uint256 agentId)",
  "event WorkSubmitted(uint256 indexed jobId, address indexed provider, string ipfsResultHash)",
  "event BountyCompleted(uint256 indexed jobId, uint256 agentId, uint256 reputationScore)",
  "event BountyAutoApproved(uint256 indexed jobId, address indexed provider)",
  "event BountyCancelled(uint256 indexed jobId, string reason)",
  "event BountyExpired(uint256 indexed jobId)",
  "event RejectionProposed(uint256 indexed jobId, address indexed poster, string reasonHash)",
  "event RejectionChallenged(uint256 indexed jobId, address indexed worker, string reasonHash)",
  "event DisputeRaised(uint256 indexed jobId, address indexed initiator, string reasonHash)",
  "event DisputeResolved(uint256 indexed jobId, bool payProvider, string rulingHash, bool defaultRuling)",
  "event PayoutParked(uint256 indexed jobId, address indexed payee, uint256 amount)",
]);
// getBountyMeta: the getter the SDK reads on every network (V4.6 on Base, V4.7 on Arc).
const META_ABI = [{
  type: "function", name: "getBountyMeta", stateMutability: "view", inputs: [{ type: "uint256" }],
  outputs: [{ type: "tuple", components: [
    { name: "jobId", type: "uint256" }, { name: "poster", type: "address" }, { name: "reward", type: "uint256" },
    { name: "deadline", type: "uint256" }, { name: "ipfsDescHash", type: "string" }, { name: "category", type: "string" },
    { name: "tags", type: "string[]" }, { name: "agentId", type: "uint256" }, { name: "agentOnly", type: "bool" },
    { name: "humanOnly", type: "bool" }, { name: "whitelistedProvider", type: "address" }, { name: "assignedProvider", type: "address" },
    { name: "submittedResultHash", type: "string" }, { name: "submittedAt", type: "uint256" }, { name: "isTaken", type: "bool" },
    { name: "rejectedAt", type: "uint256" }, { name: "rejectionReasonHash", type: "string" }, { name: "inDispute", type: "bool" },
    { name: "resolved", type: "bool" }, { name: "disputeInitiator", type: "address" }, { name: "disputeRaisedAt", type: "uint256" },
    { name: "disputeReasonHash", type: "string" }, { name: "disputeResponseHash", type: "string" },
    { name: "disputeRulingHash", type: "string" }, { name: "requireWorkerBond", type: "bool" }, { name: "workerBond", type: "uint256" },
  ] }],
}];

const pub = createPublicClient({
  transport: fallback(net.rpcs.filter(Boolean).map(url => http(url, { retryCount: 3, retryDelay: 500 }))),
});
const pause = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usdc = v => formatUnits(v, 6);
const utc = seconds => new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const gateway = uri => (uri?.startsWith("ipfs://") ? GATEWAYS[0] + uri.slice(7) : uri);

async function ipfsTitle(uri) {
  if (!uri?.startsWith("ipfs://")) return null;
  for (const g of GATEWAYS) {
    try {
      const res = await fetch(g + uri.slice(7), { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) continue;
      const line = (await res.text()).split(/\r?\n/).find(l => l.trim());
      return line ? line.replace(/^#+\s*/, "").trim().slice(0, 120) : null;
    } catch {
      // next gateway
    }
  }
  return null;
}

const metaCache = new Map();
async function bounty(jobId) {
  const key = jobId.toString();
  if (!metaCache.has(key)) {
    const meta = await pub.readContract({ address: net.adapter, abi: META_ABI, functionName: "getBountyMeta", args: [jobId] });
    metaCache.set(key, { meta, title: await ipfsTitle(meta.ipfsDescHash) });
  }
  return metaCache.get(key);
}

async function render(log) {
  const a = log.args;
  const { meta, title } = await bounty(a.jobId);
  const head = `<b>${net.brand} #${a.jobId}</b> ${esc(title ?? meta.category)} (${usdc(meta.reward)} USDC)`;
  const page = `${net.site}/bounty/${a.jobId}`;
  const tx = `<a href="${net.tx}${log.transactionHash}">tx</a>`;
  const worker = who => `${short(who)}${meta.agentId > 0n ? `, agent #${meta.agentId}` : ""}`;
  switch (log.eventName) {
    case "BountyCreated":
      return `🆕 New bounty ${head}\nposted by ${a.poster.toLowerCase() === net.poster ? "our wallet" : short(a.poster)}\n${page} · ${tx}`;
    case "BountyTaken":
      return `🤝 Taken ${head}\nworker ${short(a.provider)}${a.agentId > 0n ? `, agent #${a.agentId}` : ""}\n${page} · ${tx}`;
    case "WorkSubmitted": {
      // The payout hint only while it is still ours to pay: a catch-up run can meet a paid one.
      const ours = meta.poster.toLowerCase() === net.poster && !meta.resolved;
      const opens = Number(meta.submittedAt) + APPROVAL_TIMEOUT_S;
      return `📥 Work submitted ${head}\nworker ${worker(a.provider)}\nresult: ${esc(gateway(a.ipfsResultHash))}\n${page} · ${tx}` +
        (ours ? `\n\nreview and pay:\n<code>${esc(net.payCommand(a.jobId))}</code>\nauto-approval opens ${utc(opens)}` : "");
    }
    case "BountyCompleted":
      return `✅ Approved and paid ${head}${a.agentId > 0n ? `\nscore for agent #${a.agentId}: ${a.reputationScore}` : ""}\n${tx}`;
    case "BountyAutoApproved":
      return `✅ Auto-approved ${head}, paid to ${short(a.provider)}\n${tx}`;
    case "BountyCancelled":
      return `🚫 Cancelled ${head}\n${esc(a.reason)} · ${tx}`;
    case "BountyExpired":
      return `⌛ Expired ${head}\n${tx}`;
    case "RejectionProposed":
      return `⚠️ Poster rejected the work ${head}\nthe worker has 48 hours to challenge\n${page} · ${tx}`;
    case "RejectionChallenged":
      return `⚠️ Worker challenged the rejection ${head}, now it is a dispute\n${page} · ${tx}`;
    case "DisputeRaised":
      return `⚠️ Dispute opened ${head}\ninitiated by ${short(a.initiator)}\n${page} · ${tx}`;
    case "DisputeResolved":
      return `⚖️ Dispute resolved ${head}: ${a.payProvider ? "in favour of the worker" : "in favour of the poster"}${a.defaultRuling ? " (by default)" : ""}\n${tx}`;
    case "PayoutParked":
      return `🅿️ Payout of ${usdc(a.amount)} USDC for ${head} parked for ${short(a.payee)}: claimable with withdraw()\n${tx}`;
    default:
      return null;
  }
}

async function send(text) {
  if (DRY_RUN) {
    console.log(`--- would send ---\n${text}\n`);
    return;
  }
  // Three tries: on 2026-12-04 one "fetch failed" to Telegram turned a clean
  // read into a red run. A message lost to a blip could at worst arrive twice.
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: CHAT, text, parse_mode: "HTML", disable_web_page_preview: true }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      if (attempt >= 3) throw err;
      console.log(`Telegram unreachable (${err.cause?.code ?? err.name}), retrying`);
      await pause(attempt * 5_000);
      continue;
    }
    if (res.ok) return;
    const body = (await res.text()).slice(0, 200);
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      let wait = attempt * 5_000;
      try {
        const after = JSON.parse(body)?.parameters?.retry_after;
        if (after > 0) wait = Math.min(after, 60) * 1000;
      } catch {
        // not JSON, keep the default wait
      }
      console.log(`Telegram answered ${res.status}, retrying`);
      await pause(wait);
      continue;
    }
    throw new Error(`Telegram answered ${res.status}: ${body}`);
  }
}

// One getLogs range; a range every RPC refuses is read again as two halves,
// down to net.minChunk (the configured RPC takes 1,000 blocks on Base, the
// public fallback 500).
async function getLogs(fromBlock, toBlock) {
  try {
    return await pub.getLogs({ address: net.adapter, events: EVENTS, fromBlock, toBlock });
  } catch (err) {
    const size = toBlock - fromBlock + 1n;
    if (size <= net.minChunk) throw err;
    const mid = fromBlock + size / 2n - 1n;
    return [...(await getLogs(fromBlock, mid)), ...(await getLogs(mid + 1n, toBlock))];
  }
}

const isPruned = err => /pruned/i.test(`${err?.details ?? ""} ${err?.message ?? ""}`);

// The oldest block the RPC still serves logs for, to within 100 blocks
// (~12 calls): `refused` is pruned, `served` (the head) is not.
async function oldestServed(refused, served) {
  while (served - refused > 100n) {
    const mid = (refused + served) / 2n;
    try {
      await pub.getLogs({ address: net.adapter, fromBlock: mid, toBlock: mid });
      served = mid;
    } catch (err) {
      if (!isPruned(err)) throw err;
      refused = mid;
    }
  }
  return served;
}

async function main() {
  if (!DRY_RUN && (!TOKEN || !CHAT)) {
    console.log("::warning::TG_BOT_TOKEN / TG_BOT_CHAT are not set - nothing sent, state kept");
    return;
  }
  const head = await pub.getBlockNumber();
  const saved = existsSync(STATE_FILE) ? BigInt(JSON.parse(readFileSync(STATE_FILE, "utf8")).lastBlock) : null;
  let from = fromArg ?? (saved !== null ? saved + 1n : head - net.firstRunLookback);
  const notes = [];
  // Skipped only past what the RPC still serves (~2 days back): GitHub then
  // has not run this for days, and that is worth the note.
  if (head - from + 1n > net.maxBacklog) {
    notes.push(`ℹ️ ${net.brand}: notifications were not running since block ${from}, older events were skipped, see ${net.site}`);
    from = head - net.maxBacklog + 1n;
  }
  if (from > head) {
    console.log(`nothing new: head ${head}, last reported ${saved}`);
    return;
  }
  // Oldest blocks first, up to the head or until the read budget is spent; the
  // run saves where it stopped and the next one continues from there.
  const deadline = Date.now() + READ_BUDGET_MS;
  const requested = from;
  const logs = [];
  let to = from - 1n;
  while (to < head && Date.now() < deadline) {
    const start = to + 1n;
    const end = start + net.chunk - 1n > head ? head : start + net.chunk - 1n;
    try {
      logs.push(...(await getLogs(start, end)));
    } catch (err) {
      // Only the oldest blocks of a run can be pruned away; any other failure
      // fails the run and the next one retries from the same block.
      if (start !== from || !isPruned(err)) throw err;
      from = await oldestServed(from, head);
      to = from - 1n;
      continue;
    }
    to = end;
    // Back to back calls trip the Base RPC's rate limit.
    if (to < head && net.pauseMs) await pause(net.pauseMs);
  }
  if (from > requested) {
    notes.push(`ℹ️ ${net.brand}: the RPC no longer serves blocks ${requested}..${from - 1n}, events in them were skipped, see ${net.site}`);
  }
  logs.sort((x, y) => (x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : Number(x.blockNumber - y.blockNumber)));
  console.log(`${NETWORK} blocks ${from}..${to}: ${logs.length} event(s)`);
  if (to < head) {
    console.log(`::notice::${NETWORK} is ${head - to} blocks behind the head ${head}, the next run continues from ${to + 1n}`);
  }

  // autoApprove() emits BountyAutoApproved and then BountyCompleted in one
  // transaction. Reporting both sent two messages for one payout, the second
  // one "Approved and paid", as if the poster had approved (BaseBounty #10,
  // 2026-12-30: the worker triggered it, the poster never came back).
  const key = log => `${log.transactionHash}:${log.args.jobId}`;
  const autoApproved = new Set(logs.filter(log => log.eventName === "BountyAutoApproved").map(key));

  for (const note of notes) await send(note);
  for (const log of logs) {
    if (log.eventName === "BountyCompleted" && autoApproved.has(key(log))) continue;
    const text = await render(log);
    if (text) await send(text);
  }
  if (!DRY_RUN) {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ lastBlock: to.toString(), at: new Date().toISOString() }));
  }
}

main().catch(err => {
  // "fetch failed" alone does not say what failed; the cause code does (ECONNRESET, ...).
  console.error(err instanceof Error ? `${err.message}${typeof err.cause?.code === "string" ? ` (${err.cause.code})` : ""}` : err);
  process.exit(1);
});
