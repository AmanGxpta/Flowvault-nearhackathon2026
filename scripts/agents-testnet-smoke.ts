// Live Hedera testnet smoke for the agent fleet. Creates a throwaway "owner" (standing in for a HashPack user), an
// agent account and an HCS topic, then runs one full cycle: decision on HCS → allowance pull → SaucerSwap swap →
// outcome on HCS, then proves the network refuses a pull above the allowance, and that a large move waits for the
// owner's signature on a schedule. Spends only testnet HBAR from HEDERA_OPERATOR_ID. Prints HashScan links.
//   node --experimental-strip-types scripts/agents-testnet-smoke.ts
import { readFileSync } from "node:fs";
for (const l of readFileSync(".dev.vars", "utf8").split("\n")) {
  const m = l.match(/^([A-Z_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}
const H = await import("../lib/flowvault/agents/hedera.ts");
const C = await import("../lib/flowvault/agents/core.ts");
const { AccountAllowanceApproveTransaction, ScheduleSignTransaction } = await import("@hiero-ledger/sdk");
const log = (k: string, v: unknown) => console.log(k.padEnd(28), v);
const USDC = H.TESTNET_USDC;

const op = await H.operator();
log("operator", op.id);
const topic = await H.createTopic("FlowVault agents smoke " + new Date().toISOString());
log("topic", H.topicUrl(topic.topicId));

const owner = await H.createAgentAccount("FlowVault smoke owner", 60);
log("owner (simulated)", H.accountUrl(owner.account));
log("owner associates USDC", (await H.associate(owner.account, owner.key, [USDC])).status);
const q = await H.quoteV1(40n * 10n ** 8n, [H.WHBAR, USDC]);
const fund = await H.swapExactHbarForTokens(owner.account, owner.key, USDC, 40n * 10n ** 8n, (q[1] * 95n) / 100n, owner.account);
log("owner buys USDC", `${fund.status} ${H.txUrl(fund.txId)}`);
await new Promise((r) => setTimeout(r, 6000));
log("owner USDC", String(await H.tokenBalance(owner.account, USDC)));

const agent = await H.createAgentAccount("FlowVault agent dca (smoke)", 5);
log("agent", H.accountUrl(agent.account));
log("agent associates USDC", (await H.associate(agent.account, agent.key, [USDC])).status);
const allowance = 5_000_000n; // 5 USDC
const appr = await new AccountAllowanceApproveTransaction().approveTokenAllowance(USDC, owner.account, agent.account, allowance as any).execute(H.agentClient(owner.account, owner.key));
log("owner grants allowance", `${(await appr.getReceipt(H.agentClient(owner.account, owner.key))).status} 5 USDC → ${agent.account}`);
await new Promise((r) => setTimeout(r, 6000));
log("allowance (mirror)", String(await H.tokenAllowance(owner.account, agent.account, USDC)));

const a: any = { id: "smoke-dca", label: "dca", kind: "smart_dca", state: "active", owner: owner.account, account: agent.account, spendToken: USDC, targetToken: "HBAR", generation: 0, parentId: null, createdAt: new Date().toISOString(), ensName: null,
  params: { baseIn: "1000000", maWindow: 8, dipPower: 3, minMultBps: 2500, maxMultBps: 30000, volCap: 0.02 },
  limits: { perTradeMax: "3000000", dailyMax: "20000000", approvalAbove: "2500000", maxSlippageBps: 150 } };
const now = Date.now();
const candles = Array.from({ length: 9 }, (_, i) => ({ t: now - (8 - i) * 1800_000, close: 0.05 - i * 0.0004 }));
const market = { candles, crossCheck: null, source: "smoke:synthetic", observedAt: now };
const p = C.decide(a, market, now);
const qi = await H.quoteWithImpact(p.amountIn, [USDC, H.WHBAR], a.limits.maxSlippageBps);
const pol = C.checkPolicy(a, p.amountIn, { spentToday: 0n, allowanceLeft: await H.tokenAllowance(owner.account, agent.account, USDC), quoteSlippageBps: qi.impactBps });
const d = C.decisionRecord(a, 1, now, market, p, pol);
const sub = await H.submitRecord(topic.topicId, d);
log("decision on HCS", `seq ${sub.sequence} ${p.action} ${p.amountIn} (${pol.verdict}) ${H.txUrl(sub.txId)}`);

const pull = await H.pullApproved(owner.account, agent.account, agent.key, USDC, p.amountIn);
log("agent pulls (allowance)", `${pull.status} ${H.txUrl(pull.txId)}`);
const ra = await H.approveRouter(agent.account, agent.key, USDC, p.amountIn);
log("agent approves router", ra.status);
const sw = await H.swapExactTokensForHbar(agent.account, agent.key, USDC, p.amountIn, qi.minOut, owner.account);
log("swap → owner", `${sw.status} out ${sw.amountOut ?? "?"} tinybar ${H.txUrl(sw.txId)}`);
const o = { v: C.RECORD_VERSION, type: "outcome", agent: a.id, seq: 2, decision: C.recordHash(d), status: sw.status === "SUCCESS" ? "filled" : "failed", txIds: [pull.txId, sw.txId], amountIn: p.amountIn.toString(), amountOut: (sw.amountOut ?? qi.minOut).toString(), refPrice: d.inputs.price } as const;
const so = await H.submitRecord(topic.topicId, o as any);
log("outcome on HCS", `seq ${so.sequence} ${H.txUrl(so.txId)}`);

await new Promise((r) => setTimeout(r, 6000));
const left = await H.tokenAllowance(owner.account, agent.account, USDC);
log("allowance left", String(left));
const over = await H.pullApproved(owner.account, agent.account, agent.key, USDC, left + 1_000_000n);
log("pull ABOVE allowance", `${over.status} ${H.txUrl(over.txId)}`);

const sch = await H.scheduleOwnerTransfer(owner.account, agent.account, agent.key, USDC, 3_000_000n, "FlowVault: dca wants 3 USDC (above approval threshold)");
log("large move scheduled", `${sch.status} ${sch.scheduleId}`);
await new Promise((r) => setTimeout(r, 5000));
log("schedule before owner", JSON.stringify(await H.scheduleInfo(sch.scheduleId!)));
const ss = await new ScheduleSignTransaction().setScheduleId(sch.scheduleId!).execute(H.agentClient(owner.account, owner.key));
log("owner signs schedule", (await ss.getReceipt(H.agentClient(owner.account, owner.key))).status.toString());
await new Promise((r) => setTimeout(r, 6000));
log("schedule after owner", JSON.stringify(await H.scheduleInfo(sch.scheduleId!)));

const msgs = await H.readTopic(topic.topicId);
const recs = msgs.map((m) => m.record).filter(Boolean) as any[];
log("topic read back", `${msgs.length} messages; decision hash matches: ${C.recordHash(recs[0]) === C.recordHash(d)}`);
process.exit(0); // SDK clients keep sockets open
