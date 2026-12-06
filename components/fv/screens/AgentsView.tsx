"use client";
/* eslint-disable @typescript-eslint/no-explicit-any -- API JSON */
// Agents: a fleet of named agents that compete to manage your money on Hedera. Each has its own Hedera account and
// can only pull what your allowance lets it; every decision is on HCS before the trade; the Arena scores them
// against a plain DCA and replaces the laggard.
import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { accounts, approve, chosenWalletId, connect, selectWallet, sendSepolia, signMessage, transfer } from "@/lib/flowvault/agents/owner-wallet";
import { evmProvider, rememberSession, useMultiWallets } from "@/lib/flowvault/wallets";

const HS = "https://hashscan.io/testnet";
const usdc = (n: string | bigint | null | undefined) => (n === null || n === undefined ? "—" : (Number(n) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 }));
const hbar = (n: string | null | undefined) => (n ? (Number(n) / 1e8).toLocaleString(undefined, { maximumFractionDigits: 2 }) : "—");
const ago = (iso: string) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };
const txLink = (id: string) => `${HS}/transaction/${encodeURIComponent(id)}`;

async function api(path: string, body?: unknown): Promise<any> {
  const r = await fetch(path, { method: body ? "POST" : "GET", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined, credentials: "same-origin" });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `Request failed (${r.status})`);
  return j;
}

const card: CSSProperties = { background: "var(--fvb-FFFFFF)", border: "1px solid var(--fvb-E3E6DB)", borderRadius: "16px", padding: "18px 20px" };
const eyebrow: CSSProperties = { fontSize: "11px", letterSpacing: ".2em", fontWeight: 600, color: "var(--fvc-6F786B)" };
const muted: CSSProperties = { fontSize: "13px", color: "var(--fvc-6F786B)" };
function Btn({ children, onClick, primary, disabled, small }: { children: ReactNode; onClick: () => void; primary?: boolean; disabled?: boolean; small?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        padding: small ? "6px 10px" : "9px 14px", borderRadius: "10px", fontSize: small ? "12.5px" : "13.5px", fontWeight: 600, cursor: disabled ? "default" : "pointer", whiteSpace: "nowrap",
        border: primary ? "1px solid var(--fvb-2A4034)" : "1px solid var(--fvb-DDE1D4)", background: primary ? "var(--fvb-2A4034)" : "var(--fvb-FFFFFF)", color: primary ? "#fff" : "var(--fvc-1E2A22)", opacity: disabled ? 0.55 : 1,
      }}
    >
      {children}
    </button>
  );
}
function Chip({ children, tone }: { children: ReactNode; tone: "good" | "warn" | "bad" | "info" | "plain" }) {
  const t = { good: ["var(--fvb-E2EAD6)", "var(--fvc-3F6B3C)"], warn: ["var(--fvb-F6EBDD)", "var(--fvc-8A5F25)"], bad: ["var(--fvb-F6E3DE)", "var(--fvc-9A3F32)"], info: ["var(--fvb-E7ECF3)", "var(--fvc-3F5A7A)"], plain: ["var(--fvb-EEF0E8)", "var(--fvc-5B6458)"] }[tone];
  return <span style={{ fontSize: "11px", fontWeight: 600, letterSpacing: ".04em", padding: "3px 8px", borderRadius: "6px", background: t[0], color: t[1], whiteSpace: "nowrap" }}>{children}</span>;
}
const A = ({ href, children }: { href: string; children: ReactNode }) => <a href={href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} style={{ color: "var(--fvc-3F6B3C)", textDecoration: "none", borderBottom: "1px dotted var(--fvb-9DB48C)" }}>{children}</a>;

export function AgentsView() {
  const [data, setData] = useState<any>(null);
  const [evm, setEvm] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: "good" | "bad"; text: string } | null>(null);
  const [grant, setGrant] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [fleetLabel, setFleetLabel] = useState("");
  useEffect(() => { if (!selected) return; const k = (e: KeyboardEvent) => { if (e.key === "Escape") setSelected(null); }; window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [selected]);
  const [progress, setProgress] = useState<Progress | null>(null);
  // The page behind an open dialog stays put until it closes.
  const dialogOpen = !!selected || !!progress;
  useEffect(() => {
    if (!dialogOpen) return;
    const html = document.documentElement, body = document.body, prev = [html.style.overflow, body.style.overflow, body.style.paddingRight];
    const gap = window.innerWidth - html.clientWidth;
    html.style.overflow = "hidden"; body.style.overflow = "hidden"; if (gap > 0) body.style.paddingRight = gap + "px";
    return () => { html.style.overflow = prev[0]; body.style.overflow = prev[1]; body.style.paddingRight = prev[2]; };
  }, [dialogOpen]);

  /** Long on-chain work (creating, spawning, naming) runs behind a progress dialog: what is happening, elapsed time,
   * then what was created with links, or the error. The server doesn't report steps, so none is marked done early. */
  const withProgress = async (title: string, steps: string[], fn: () => Promise<{ lines: { label: string; value: string; href?: string }[]; note?: string }>) => {
    setBusy("progress"); setMsg(null);
    setProgress({ title, steps, startedAt: Date.now(), result: null, error: null });
    try {
      const result = await fn();
      setProgress((p) => (p ? { ...p, result } : p));
      await load();
    } catch (e) {
      setProgress((p) => (p ? { ...p, error: (e as Error).message } : p));
    } finally {
      setBusy(null);
    }
  };
  const agentLines = (a: any) => [
    { label: "Agent", value: a.ensName ?? a.label },
    { label: "Hedera account", value: a.account, href: `${HS}/account/${a.account}` },
    ...(a.identity ? [{ label: "ERC-8004 identity", value: `#${a.identity.agentId}`, href: `${HS}/transaction/${a.identity.txHash}` }] : [{ label: "ERC-8004 identity", value: "retried on its next cycle" }]),
    ...(a.ensName ? [{ label: "ENS name", value: a.ensName, href: `https://sepolia.app.ens.domains/${a.ensName}` }] : []),
  ];
  const createSteps = (named: boolean, uni: boolean) => [
    "Creating the agent's own Hedera account (its key is sealed; FlowVault never holds yours)",
    uni ? "Funding a little Sepolia gas for its Uniswap trades" : "Linking the account to USDC",
    "The agent registers its ERC-8004 identity on Hedera",
    ...(named ? ["Registering its ENS name, with a resolver only it can edit"] : []),
    "Writing \"created\" to your fleet's HCS decision log",
  ];
  const create = (kind: "smart_dca" | "momentum", venue?: "uniswap-sepolia") =>
    withProgress(`Spawning a ${venue ? "Uniswap DCA" : kind === "smart_dca" ? "Smart DCA" : "Momentum"} agent`, createSteps(!!data?.fleet?.ensFleet, !!venue), async () => {
      const a = (await api("/api/agents", { op: "create", kind, ...(venue ? { venue } : {}) })).agent;
      return { lines: agentLines(a), note: `Next: set ${a.label}'s allowance on its card. Until then it can decide but can't spend.` };
    });

  const load = useCallback(async () => {
    try { setData(await api("/api/agents")); } catch (e) { setMsg({ tone: "bad", text: (e as Error).message }); }
  }, []);
  useEffect(() => { void load(); const t = setInterval(load, 20_000); return () => clearInterval(t); }, [load]);

  const act = async (label: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(label); setMsg(null);
    try { await fn(); if (ok) setMsg({ tone: "good", text: ok }); await load(); }
    catch (e) { setMsg({ tone: "bad", text: (e as Error).message }); }
    finally { setBusy(null); }
  };

  const multi = useMultiWallets();
  const connectedEvm = multi.sessions.filter((x) => x.chain === "evm");
  const signIn = (from?: { walletId: string; walletName: string; icon?: string; address: string }) => act("signin", async () => {
    if (from) { const p = evmProvider(from.walletId); if (!p) throw new Error(`${from.walletName} isn't available in this browser.`); selectWallet(from.walletId, p as any); }
    const address = await connect();
    if (from && address !== from.address.toLowerCase()) throw new Error(`${from.walletName} is on ${address}; select ${from.address} in it and try again.`);
    const c = await api("/api/agents/auth", { op: "challenge_evm", address });
    const signature = await signMessage(address, c.message);
    const r = await api("/api/agents/auth", { op: "prove_evm", challengeId: c.challengeId, signature });
    setEvm(r.evm);
    // The same wallet now shows as connected in the header too (no second signature).
    rememberSession({ chain: "evm", walletId: from?.walletId ?? chosenWalletId(), walletName: from?.walletName ?? "MetaMask", icon: from?.icon, address: r.evm });
    if (r.created) setMsg({ tone: "good", text: `Created your Hedera testnet account ${r.owner} for this address. Your first MetaMask transaction completes it.` });
  });
  const ensureEvm = async (): Promise<string> => evm ?? (await connect().then((a) => (setEvm(a), a)));

  const agents: any[] = data?.agents ?? [];
  const active = agents.filter((a) => a.state !== "pruned");
  const pruned = agents.filter((a) => a.state === "pruned");
  const leader = useMemo(() => active.filter((a) => a.score?.edgeBps !== null && a.score?.edgeBps !== undefined).sort((x, y) => y.score.edgeBps - x.score.edgeBps)[0]?.id, [active]);
  const events: any[] = data?.events ?? [];
  const openAgent = selected ? agents.find((x) => x.id === selected) ?? null : null;
  const pending: any[] = (data?.approvals ?? []).filter((a: any) => a.status === "pending");
  const byId = Object.fromEntries(agents.map((a) => [a.id, a]));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "22px", paddingBottom: "40px" }}>
      {progress ? <ProgressDialog p={progress} onClose={() => setProgress(null)} /> : null}
      {openAgent ? (() => { const a = openAgent; const s = a.score ?? {}; const edge = s.edgeBps; const mine = events.filter((e) => e.agentId === a.id); return (
        <div role="dialog" aria-modal="true" aria-label={a.ensName ?? a.label} onClick={() => setSelected(null)} onKeyDown={(e) => { if (e.key === "Escape") setSelected(null); }} style={{ position: "fixed", inset: 0, zIndex: 900, background: "rgba(16,22,18,.55)", backdropFilter: "blur(3px)", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "6vh 20px", overflowY: "auto" }}>
          <div onClick={(e) => e.stopPropagation()} style={{ ...card, width: "min(860px,100%)", padding: "22px 24px", boxShadow: "0 24px 70px rgba(0,0,0,.35)", display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <div style={{ fontWeight: 650, fontSize: 19 }}>{a.ensName ? <A href={`https://sepolia.app.ens.domains/${a.ensName}`}>{a.ensName}</A> : a.label}</div>
              <Chip tone="plain">{a.kind === "smart_dca" ? "Smart DCA" : "Momentum"}{a.generation ? ` · gen ${a.generation}` : ""}</Chip>
              <Chip tone="info">{a.venue === "uniswap-sepolia" ? "Uniswap · Sepolia · USDC→ETH" : "SaucerSwap · Hedera · USDC→HBAR"}</Chip>
              {a.state === "paused" ? <Chip tone="warn">Paused</Chip> : null}
              <div style={{ flex: 1 }} />
              <Btn small onClick={() => setSelected(null)}>Close</Btn>
            </div>
            <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
              <div><div style={eyebrow}>VS PLAIN DCA</div><div style={{ marginTop: 3, fontSize: 22, fontWeight: 600, fontVariantNumeric: "tabular-nums", color: edge > 0 ? "var(--fvc-3F6B3C)" : edge < 0 ? "var(--fvc-9A3F32)" : "inherit" }}>{s.status === "scored" ? `${edge > 0 ? "+" : ""}${edge} bps` : "—"}</div></div>
              <div><div style={eyebrow}>CYCLES · FILLS</div><div style={{ marginTop: 3, fontSize: 22, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{s.cycles ?? 0} · {s.fills ?? 0}</div></div>
              <div><div style={eyebrow}>ALLOWANCE LEFT</div><div style={{ marginTop: 3, fontSize: 22, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{usdc(a.allowance)}</div></div>
              <div><div style={eyebrow}>DECIDES</div><div style={{ marginTop: 3, fontSize: 22, fontWeight: 600 }}>every {(a.cycleMin ?? 30) < 60 ? `${a.cycleMin ?? 30} min` : `${(a.cycleMin ?? 30) / 60} h`}</div></div>
            </div>
                    <div style={muted}>{s.status === "scored" ? `Average cost ${s.avgCost?.toFixed(5)} vs ${s.benchAvgCost?.toFixed(5)} for plain DCA; deployed ${s.deployedPct}% of the plain budget.` : `Not enough data yet: ${s.cycles ?? 0}/8 cycles, ${s.fills ?? 0}/4 fills. New agents aren't scored low; they aren't scored.`}</div>
                    <div style={{ fontSize: 12.5, color: "var(--fvc-8A9285)" }}>
                      Account <A href={a.accountUrl}>{a.account}</A>{a.identity ? <> · <A href={`${HS}/transaction/${a.identity.txHash}`}>ERC-8004 #{a.identity.agentId}</A></> : null} · per trade ≤ {usdc(a.limits.perTradeMax)} · daily ≤ {usdc(a.limits.dailyMax)} · you approve ≥ {usdc(a.limits.approvalAbove)} USDC
                    </div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <input value={grant[a.id] ?? "10"} onChange={(e) => setGrant({ ...grant, [a.id]: e.target.value.replace(/[^0-9.]/g, "") })} style={{ width: 64, padding: "6px 8px", borderRadius: 8, border: "1px solid var(--fvb-DDE1D4)", background: "var(--fvb-FFFFFF)", color: "inherit", fontSize: 13 }} aria-label="Allowance in USDC" />
                      <Btn small disabled={!!busy || !a.evm} onClick={() => act("grant" + a.id, async () => { const from = await ensureEvm(); const amt = BigInt(Math.round(Number(grant[a.id] ?? "10") * 1e6)); if (a.venue !== "uniswap-sepolia" && (data.balances?.usdc === null || data.balances?.usdc === undefined)) { /* Hedera refuses an allowance for a token the account isn't linked to (TOKEN_NOT_ASSOCIATED_TO_ACCOUNT); receiving test USDC links it. */ setMsg({ tone: "good", text: "Your account isn't linked to USDC yet: getting test USDC first (that links it), then the allowance." }); await api("/api/agents", { op: "faucet" }); await new Promise((ok) => setTimeout(ok, 6000)); } if (a.venue === "uniswap-sepolia") await sendSepolia(from, a.spendToken, "0x095ea7b3" + a.evm.replace(/^0x/, "").padStart(64, "0") + amt.toString(16).padStart(64, "0")); else await approve(from, data.balances.usdcToken, a.evm, amt); }, `Allowance set: ${a.label} may pull up to ${grant[a.id] ?? "10"} USDC, one trade at a time.`)}>{busy === "grant" + a.id ? "Check MetaMask…" : "Set allowance"}</Btn>
                      <Btn small disabled={!!busy || a.state !== "active"} onClick={() => act("run" + a.id, async () => { const r = await api("/api/agents", { op: "run", id: a.id }); setMsg({ tone: r.result.error ? "bad" : "good", text: `${a.label}: ${r.result.why}${r.result.outcome ? ` → ${r.result.outcome.record.status}` : ""}` }); })}>{busy === "run" + a.id ? "Deciding…" : "Run now"}</Btn>
                      <Btn small disabled={!!busy} onClick={() => act("st" + a.id, () => api("/api/agents", { op: a.state === "paused" ? "resume" : "pause", id: a.id }))}>{a.state === "paused" ? "Resume" : "Pause"}</Btn>
                      <select aria-label="How often this agent decides" value={a.cycleMin ?? 30} disabled={!!busy} onChange={(e) => act("cad" + a.id, () => api("/api/agents", { op: "cadence", id: a.id, cycleMin: Number(e.target.value) }), `${a.label} now decides every ${e.target.value} minutes.`)} style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid var(--fvb-DDE1D4)", background: "var(--fvb-FFFFFF)", color: "inherit", fontSize: 12.5 }}>
                        {[5, 15, 30, 60, 240].map((m) => <option key={m} value={m}>every {m < 60 ? `${m} min` : `${m / 60} h`}</option>)}
                      </select>
                    </div>
            <div style={{ fontSize: 15, fontWeight: 600, marginTop: 6 }}>Its decisions</div>
            <div style={{ border: "1px solid var(--fvb-E3E6DB)", borderRadius: 12, overflow: "hidden", maxHeight: "48vh", overflowY: "auto" }}>
              {!mine.length ? <div style={{ padding: 16, ...muted }}>No decisions yet.</div> : mine.slice(0, 60).map((e, i) => <EventRow key={e.id} e={e} agent={a} first={i === 0} />)}
            </div>
          </div>
        </div>
      ); })() : null}
      <div>
        <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
          <span style={eyebrow}>AGENTS · HEDERA TESTNET</span>
          <Chip tone="info">Decisions on HCS before every trade</Chip>
        </div>
        <h1 style={{ margin: "12px 0 0", fontSize: "clamp(30px,5vw,46px)", fontWeight: 500, letterSpacing: "-0.035em", lineHeight: 1.06 }}>Agents that have to earn your money.</h1>
        <p style={{ margin: "12px 0 0", fontSize: "15.5px", color: "var(--fvc-5B6458)" }}>
          Each agent has its own Hedera account and can only pull what your allowance lets it, one trade at a time. Every decision is written to Hedera Consensus Service before anything moves. The Arena scores each agent against a plain DCA and replaces the one that falls behind.
        </p>
      </div>

      {msg ? <div style={{ ...card, padding: "12px 16px", borderColor: msg.tone === "good" ? "var(--fvb-C9D9BF)" : "var(--fvb-EBCFC8)", background: msg.tone === "good" ? "var(--fvb-F4F7EE)" : "var(--fvb-F4ECE9)", fontSize: "13.5px" }}>{msg.text}</div> : null}

      {!data ? <div style={muted}>Loading…</div> : !data.owner ? (
        <div style={{ ...card, display: "flex", flexDirection: "column", gap: "12px", maxWidth: "640px" }}>
          <div style={{ fontWeight: 600, fontSize: "16px" }}>Sign in with MetaMask on Hedera testnet</div>
          <div style={muted}>Signing is free and moves nothing. If your address has no Hedera testnet account yet, FlowVault creates one and sends it a little test HBAR.</div>
          {connectedEvm.length ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Already connected to FlowVault: choose the wallet that owns your fleet (its Hedera testnet account holds the funds)</div>
              {connectedEvm.map((w) => (
                <div key={w.walletId + w.address} style={{ display: "flex", alignItems: "center", gap: 10, border: "1px solid var(--fvb-E3E6DB)", borderRadius: 12, padding: "8px 12px" }}>
                  {w.icon ? <img src={w.icon} alt="" width={22} height={22} style={{ borderRadius: 6 }} /> : null}
                  <span style={{ fontWeight: 600 }}>{w.walletName}</span>
                  <span style={{ fontFamily: "ui-monospace, monospace", fontSize: 12.5, color: "var(--fvc-6F786B)" }}>{w.address.slice(0, 8)}…{w.address.slice(-6)}</span>
                  <div style={{ flex: 1 }} />
                  <Btn small primary onClick={() => signIn(w)} disabled={!!busy}>{busy === "signin" ? "Check your wallet…" : "Sign in with this wallet"}</Btn>
                </div>
              ))}
              <div style={{ fontSize: 12.5, color: "var(--fvc-8A9285)" }}>One free signature. A fleet is owned by one address; switch wallets by signing out and in.</div>
            </div>
          ) : null}
          <div><Btn primary={!connectedEvm.length} onClick={() => signIn()} disabled={!!busy}>{busy === "signin" ? "Check MetaMask…" : connectedEvm.length ? "Use another MetaMask account" : "Connect MetaMask"}</Btn></div>
        </div>
      ) : (
        <>
          <div style={{ ...card, display: "flex", gap: "22px", flexWrap: "wrap", alignItems: "center" }}>
            <div><div style={eyebrow}>OWNER</div><div style={{ marginTop: 4, fontWeight: 600 }}><A href={`${HS}/account/${data.owner}`}>{data.owner}</A></div></div>
            <div><div style={eyebrow}>USDC (TESTNET)</div><div style={{ marginTop: 4, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{usdc(data.balances?.usdc)}</div></div>
            <div><div style={eyebrow}>HBAR</div><div style={{ marginTop: 4, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{hbar(data.balances?.hbar)}</div></div>
            {data.balances?.sepoliaUsdc !== null && data.balances?.sepoliaUsdc !== undefined ? <div><div style={eyebrow}>USDC (SEPOLIA)</div><div style={{ marginTop: 4, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{usdc(data.balances.sepoliaUsdc)}</div></div> : null}
            <div><div style={eyebrow}>DECISION LOG</div><div style={{ marginTop: 4, fontWeight: 600 }}>{data.fleet ? <A href={data.fleet.topicUrl}>HCS topic {data.fleet.topicId}</A> : "created with your first agent"}</div></div>
            <div style={{ flex: 1 }} />
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {data.fleet ? <Btn onClick={() => { window.location.href = `?view=verify&topic=${data.fleet.topicId}`; }}>Verify</Btn> : null}
              <Btn onClick={() => act("faucet", () => api("/api/agents", { op: "faucet" }), "Test USDC is on its way to your account.")} disabled={!!busy}>{busy === "faucet" ? "Sending…" : "Get test USDC"}</Btn>
              <Btn onClick={() => act("signout", () => api("/api/agents/auth", { op: "signout" }))} disabled={!!busy}>Sign out</Btn>
            </div>
          </div>

          {pending.length ? (
            <div style={{ ...card, borderColor: "var(--fvb-DDC6A4)", background: "var(--fvb-FFF6E8)" }}>
              <div style={eyebrow}>WAITING FOR YOU</div>
              {pending.map((ap) => (
                <div key={ap.scheduleId} style={{ display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap", marginTop: 10 }}>
                  <div style={{ flex: 1, minWidth: 260, fontSize: 14 }}><b>{byId[ap.agentId]?.label ?? "agent"}</b> wants to buy HBAR with <b>{usdc(ap.amount)} USDC</b>. That's above its approval threshold, so it waits for your signature. Nothing moves unless you approve.</div>
                  {ap.mode === "transfer" ? (
                    <Btn primary disabled={!!busy} onClick={() => act("ap" + ap.scheduleId, async () => { const from = await ensureEvm(); if (ap.chain === "sepolia") await sendSepolia(from, ap.token, "0xa9059cbb" + ap.agentEvm.replace(/^0x/, "").padStart(64, "0") + BigInt(ap.amount).toString(16).padStart(64, "0")); else await transfer(from, ap.token, ap.agentEvm, BigInt(ap.amount)); await api("/api/agents", { op: "settle" }); }, "Approved. The agent swapped and sent the HBAR to you.")}>
                      {busy === "ap" + ap.scheduleId ? "Approving…" : `Approve · send ${usdc(ap.amount)} USDC`}
                    </Btn>
                  ) : <A href={`${HS}/schedule/${ap.scheduleId}`}>Sign schedule {ap.scheduleId}</A>}
                </div>
              ))}
            </div>
          ) : null}

          <NamesCard data={data} busy={busy} act={act} fleetLabel={fleetLabel} setFleetLabel={setFleetLabel} withProgress={withProgress} />

          <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
            <div style={{ fontSize: 20, fontWeight: 600, letterSpacing: "-0.02em" }}>Your fleet</div>
            <div style={muted}>Goal: turn USDC into HBAR at a lower average cost than buying the same amount every cycle.</div>
            <div style={{ flex: 1 }} />
            <Btn small onClick={() => create("smart_dca")} disabled={!!busy}>+ Smart DCA</Btn>
            <Btn small onClick={() => create("momentum")} disabled={!!busy}>+ Momentum</Btn>
            <Btn small onClick={() => create("smart_dca", "uniswap-sepolia")} disabled={!!busy}>+ Uniswap DCA</Btn>
            <Btn small onClick={() => withProgress("Arena round", ["Reading every agent's decisions and outcomes from HCS", "Scoring each agent against a plain DCA at the same prices", "Agents write their own scores to their ENS names", "If one is clearly behind: pruning it (its ENS name is removed) and spawning a variant of the leader"], async () => {
              const r = (await api("/api/agents", { op: "arena" })).arena;
              if (!r.pruned) return { lines: [{ label: "Result", value: r.reason }] };
              return { lines: [{ label: "Pruned", value: `${r.pruned.label}: ${r.reason}` }, ...(r.spawned ? agentLines(r.spawned).map((l: any) => ({ ...l, label: l.label === "Agent" ? "Spawned" : l.label })) : [])], note: r.spawned ? `Next: set ${r.spawned.label}'s allowance on its card.` : undefined };
            })} disabled={!!busy}>Run Arena round</Btn>
          </div>

          {active.length ? <FleetMap agents={active} events={data.events ?? []} owner={data.owner} busy={busy} selected={selected} onSelect={(id) => setSelected(id)} leader={leader} /> : null}

          {!active.length ? <div style={{ ...card, ...muted }}>No agents yet. Add a Smart DCA and a Momentum agent, give each a small allowance, and let them compete.</div> : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(300px,1fr))", gap: 14 }}>
              {active.map((a) => {
                const s = a.score ?? {};
                const edge = s.edgeBps;
                return (
                  <div key={a.id} role="button" tabIndex={0} aria-label={`Open ${a.ensName ?? a.label}`} onClick={() => setSelected(a.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelected(a.id); } }} style={{ ...card, display: "flex", flexDirection: "column", gap: 10, cursor: "pointer" }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <div style={{ fontWeight: 650, fontSize: 16 }}>{a.ensName ? <A href={`https://sepolia.app.ens.domains/${a.ensName}`}>{a.ensName}</A> : a.label}</div>
                      <Chip tone="plain">{a.kind === "smart_dca" ? "Smart DCA" : "Momentum"}{a.generation ? ` · gen ${a.generation}` : ""}</Chip>
                      <Chip tone="info">{a.venue === "uniswap-sepolia" ? "Uniswap · Sepolia · USDC→ETH" : "SaucerSwap · Hedera · USDC→HBAR"}</Chip>
                      {a.state === "paused" ? <Chip tone="warn">Paused</Chip> : null}
                      {a.id === leader ? <Chip tone="good">Leading</Chip> : null}
                    </div>
                    <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
                      <div><div style={eyebrow}>VS PLAIN DCA</div><div style={{ marginTop: 3, fontSize: 20, fontWeight: 600, fontVariantNumeric: "tabular-nums", color: edge > 0 ? "var(--fvc-3F6B3C)" : edge < 0 ? "var(--fvc-9A3F32)" : "inherit" }}>{s.status === "scored" ? `${edge > 0 ? "+" : ""}${edge} bps` : "—"}</div></div>
                      <div><div style={eyebrow}>CYCLES · FILLS</div><div style={{ marginTop: 3, fontSize: 20, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{s.cycles ?? 0} · {s.fills ?? 0}</div></div>
                      <div><div style={eyebrow}>ALLOWANCE LEFT</div><div style={{ marginTop: 3, fontSize: 20, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{usdc(a.allowance)}</div></div>
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--fvc-3F6B3C)", fontWeight: 600 }}>Open for its allowance, Run now, Pause, how often it decides, and its decisions →</div>
                  </div>
                );
              })}
            </div>
          )}
          {pruned.length ? <div style={muted}>Pruned by the Arena: {pruned.map((a) => `${a.label} (gen ${a.generation})`).join(", ")}. Revoke their allowances in MetaMask by setting them to 0.</div> : null}

          <div>
            <div style={{ fontSize: 20, fontWeight: 600, letterSpacing: "-0.02em" }}>Decision log</div>
            <div style={{ ...muted, marginTop: 4 }}>What each agent saw, what it chose, what it turned down, and what happened. The HCS copy is the record; this is a cache of it.</div>
            <div style={{ ...card, marginTop: 10, padding: 0 }}>
              {!events.length ? <div style={{ padding: 18, ...muted }}>Nothing yet.</div> : events.slice(0, 60).map((e, i) => <EventRow key={e.id} e={e} agent={byId[e.agentId]} first={i === 0} />)}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

type FlowState = "waiting" | "signing" | "moving" | "done" | "failed";
/** What an agent did last, as a flow state: filled → done, waiting for you → signing, refused/failed → failed,
 * running now → moving, holding or nothing yet → waiting. */
function lastState(a: any, events: any[], running: boolean): { state: FlowState; text: string } {
  if (running) return { state: "moving", text: "deciding now…" };
  const e = events.find((x) => x.agentId === a.id && (x.kind === "outcome" || x.kind === "decision"));
  if (!e) return { state: "waiting", text: "no decision yet" };
  const r = e.record;
  if (e.kind === "outcome") {
    if (r.status === "filled") return { state: "done", text: `filled ${usdc(r.amountIn)} USDC · ${ago(e.at)}` };
    if (r.status === "scheduled") return { state: "signing", text: "waiting for you" };
    return { state: "failed", text: r.status === "refused_by_network" ? "refused on-chain" : `failed · ${ago(e.at)}` };
  }
  if (r.policy?.verdict === "refused") return { state: "failed", text: `refused: ${r.policy.failed.join(", ")}` };
  return { state: "waiting", text: `${r.proposal.action === "hold" ? "holding" : "deciding"} · ${ago(e.at)}` };
}

/** The fleet as a flow, like a multi-swap run: your wallet → each agent (its allowance) → the venue it trades on.
 * Lines move while an agent is deciding, turn solid green when its last trade filled, amber while it waits for you,
 * red when it was refused. Click an agent to see its decisions. */
function FleetMap({ agents, events, owner, busy, selected, onSelect, leader }: { agents: any[]; events: any[]; owner: string; busy: string | null; selected: string | null; onSelect: (id: string) => void; leader?: string }) {
  const rowH = 58, h = Math.max(agents.length * rowH + 24, 170), cy = h / 2;
  const venues = [...new Set(agents.map((a) => a.venue ?? "hedera"))].sort();
  const vy = (v: string) => (venues.length === 1 ? cy : ((venues.indexOf(v) + 1) * h) / (venues.length + 1));
  const ay = (i: number) => 12 + i * rowH + rowH / 2;
  const states = agents.map((a) => lastState(a, events, busy === "run" + a.id));
  const node: CSSProperties = { position: "absolute", transform: "translate(-50%,-50%)", display: "flex", alignItems: "center", gap: 8, background: "var(--fvb-FFFFFF)", border: "1px solid var(--fvb-E3E6DB)", borderRadius: 999, padding: "5px 12px 5px 6px", fontSize: 12.5, whiteSpace: "nowrap", boxShadow: "0 1px 2px rgba(0,0,0,.04)" };
  const dot = (st: FlowState) => ({ width: 10, height: 10, borderRadius: "50%", flexShrink: 0, background: { waiting: "var(--fvb-D5DACB)", signing: "var(--fvb-C08A45)", moving: "var(--fvb-4E7A4A)", done: "var(--fvb-4E7A4A)", failed: "var(--fvb-B4543F)" }[st], animation: st === "moving" ? "fvpulse 1.2s infinite" : "none" });
  return (
    <div className="fv-collect-map" style={{ height: h, margin: 0 }} aria-label="Fleet flow: your wallet, your agents and where they trade">
      <svg viewBox={`0 0 1000 ${h}`} preserveAspectRatio="none">
        {agents.map((a, i) => <path key={"o" + a.id} d={`M 110 ${cy} C 260 ${cy}, 300 ${ay(i)}, 440 ${ay(i)}`} className={"fv-collect-path is-" + (BigInt(a.allowance ?? "0") > 0n ? "done" : "waiting")} vectorEffect="non-scaling-stroke" />)}
        {agents.map((a, i) => <path key={"v" + a.id} d={`M 600 ${ay(i)} C 740 ${ay(i)}, 760 ${vy(a.venue ?? "hedera")}, 880 ${vy(a.venue ?? "hedera")}`} className={"fv-collect-path is-" + states[i].state} vectorEffect="non-scaling-stroke" />)}
      </svg>
      <div style={{ ...node, left: "7%", top: cy, fontWeight: 650 }} title="Your wallet: grants each agent an allowance and receives every fill">
        <span style={{ width: 26, height: 26, borderRadius: "50%", background: "var(--fvb-2A4034)", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12 }}>You</span>
        <span>{owner}</span>
      </div>
      {agents.map((a, i) => (
        <button key={a.id} type="button" onClick={() => onSelect(a.id)} title={`${a.ensName ?? a.label}: ${states[i].text}. Allowance ${usdc(a.allowance)} USDC. Click for its decisions.`}
          style={{ ...node, left: "52%", top: ay(i), cursor: "pointer", font: "inherit", color: "inherit", borderColor: selected === a.id ? "var(--fvb-4E7A4A)" : a.id === leader ? "var(--fvb-9DB48C)" : "var(--fvb-E3E6DB)", outline: selected === a.id ? "2px solid var(--fvb-C9D9BF)" : "none" }}>
          <span style={dot(states[i].state)} />
          <span style={{ fontWeight: 650 }}>{a.ensName ? a.ensName.split(".")[0] : a.label}</span>
          <span style={{ color: "var(--fvc-8A9285)" }}>{states[i].text}</span>
          <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, color: a.score?.edgeBps > 0 ? "var(--fvc-3F6B3C)" : a.score?.edgeBps < 0 ? "var(--fvc-9A3F32)" : "var(--fvc-8A9285)" }}>{a.score?.status === "scored" ? `${a.score.edgeBps > 0 ? "+" : ""}${a.score.edgeBps} bps` : `${a.score?.cycles ?? 0}/8`}</span>
        </button>
      ))}
      {venues.map((v) => (
        <div key={v} style={{ ...node, left: "93%", top: vy(v), fontWeight: 650 }} title={v === "hedera" ? "SaucerSwap V1 on Hedera testnet: USDC → HBAR, paid straight to you" : "Uniswap Trading API on Sepolia: USDC → ETH, paid to you"}>
          <span style={{ width: 26, height: 26, borderRadius: "50%", background: v === "hedera" ? "var(--fvb-111144)" : "var(--fvb-F6E3DE)", color: v === "hedera" ? "#fff" : "var(--fvc-9A3F32)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700 }}>{v === "hedera" ? "H" : "🦄"}</span>
          <span>{v === "hedera" ? "SaucerSwap" : "Uniswap"}</span>
        </div>
      ))}
    </div>
  );
}

interface Progress { title: string; steps: string[]; startedAt: number; result: { lines: { label: string; value: string; href?: string }[]; note?: string } | null; error: string | null }
function ProgressDialog({ p, onClose }: { p: Progress; onClose: () => void }) {
  const [now, setNow] = useState(Date.now());
  const running = !p.result && !p.error;
  useEffect(() => { if (!running) return; const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, [running]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !running) onClose(); }; window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [running, onClose]);
  const secs = Math.round(((running ? now : Date.now()) - p.startedAt) / 1000);
  return (
    <div role="dialog" aria-modal="true" aria-label={p.title} onClick={() => !running && onClose()} style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(16,22,18,.55)", backdropFilter: "blur(3px)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
      <style>{`@keyframes fvspin{to{transform:rotate(360deg)}}`}</style>
      <div onClick={(e) => e.stopPropagation()} style={{ ...card, width: "min(560px,100%)", padding: "24px 26px", boxShadow: "0 24px 70px rgba(0,0,0,.35)", display: "flex", flexDirection: "column", gap: 16 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {running ? <span aria-hidden style={{ width: 20, height: 20, borderRadius: "50%", border: "2.5px solid var(--fvb-D5DACB)", borderTopColor: "var(--fvc-3F6B3C)", animation: "fvspin .8s linear infinite", flexShrink: 0 }} />
            : <span aria-hidden style={{ width: 22, height: 22, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 700, color: "#fff", background: p.error ? "var(--fvb-B4543F)" : "var(--fvb-4E7A4A)", flexShrink: 0 }}>{p.error ? "✕" : "✓"}</span>}
          <div style={{ fontSize: 18, fontWeight: 650, letterSpacing: "-0.01em", flex: 1 }}>{p.title}</div>
          <div style={{ fontSize: 12.5, color: "var(--fvc-8A9285)", fontVariantNumeric: "tabular-nums" }}>{secs}s</div>
        </div>
        {running ? (
          <>
            <div style={muted}>Real transactions on Hedera{p.steps.some((x) => /ENS|Sepolia/.test(x)) ? " and Sepolia" : ""}; this usually takes 30–90 seconds. Keep this page open.</div>
            <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 7, fontSize: 13.5, color: "var(--fvc-4A5349)" }}>
              {p.steps.map((x) => <li key={x}>{x}</li>)}
            </ol>
          </>
        ) : p.error ? (
          <div style={{ fontSize: 13.5, color: "var(--fvc-9A3F32)" }}>{p.error}</div>
        ) : (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "8px 14px", fontSize: 13.5 }}>
              {p.result!.lines.map((l, i) => (
                <div key={i} style={{ display: "contents" }}>
                  <div style={{ color: "var(--fvc-8A9285)" }}>{l.label}</div>
                  <div style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{l.href ? <A href={l.href}>{l.value}</A> : l.value}</div>
                </div>
              ))}
            </div>
            {p.result!.note ? <div style={muted}>{p.result!.note}</div> : null}
          </>
        )}
        {!running ? <div style={{ display: "flex", justifyContent: "flex-end" }}><Btn primary onClick={onClose}>Done</Btn></div> : null}
      </div>
    </div>
  );
}

const ETH = (wei: string) => (Number(wei) / 1e18).toFixed(3);
function NamesCard({ data, busy, act, fleetLabel, setFleetLabel, withProgress }: { data: any; busy: string | null; act: (l: string, f: () => Promise<unknown>, ok?: string) => Promise<void>; fleetLabel: string; setFleetLabel: (s: string) => void; withProgress: (title: string, steps: string[], fn: () => Promise<{ lines: { label: string; value: string; href?: string }[]; note?: string }>) => Promise<void> }) {
  const ens = data.ens;
  const named = data.fleet?.ensFleet;
  if (!ens) return null;
  if (ens.error) return <div style={{ ...card, ...muted }}>ENS on Sepolia isn't reachable right now ({ens.error}).</div>;
  const needGas = BigInt(ens.operatorEth ?? "0") < 20_000_000_000_000_000n;
  const fromOwner = async () => { const list = await accounts(); const want = String(ens.owner).toLowerCase(); if (!list.includes(want)) throw new Error(`Switch MetaMask to ${ens.owner}, the owner of ${ens.name}.`); return want; };
  return (
    <div style={{ ...card, display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <span style={eyebrow}>NAMES · ENSv2 ON SEPOLIA</span>
        {named ? <Chip tone="good">{named.name}</Chip> : ens.ready ? <Chip tone="info">{ens.name} is ready</Chip> : <Chip tone="warn">Setup needed</Chip>}
      </div>
      {named ? (
        <div style={{ fontSize: 13.5 }}>
          Your fleet is <A href={`https://sepolia.app.ens.domains/${named.name}`}>{named.name}</A>. Each agent is a name under it with its own resolver: the agent's own key may edit only its records (status, score), FlowVault registers a name when the Arena spawns an agent and removes it when the Arena prunes one. Records include ENSIP-26 agent context, ENSIP-25 link to its ERC-8004 identity on Hedera, ENSIP-28 Hedera account with the agent's signed consent, and ENSIP-31 payment preference (USDC on Hedera).
        </div>
      ) : !ens.ready ? (
        <>
          <div style={{ fontSize: 13.5 }}>Agents get names under <b>{ens.name}</b> (owner {String(ens.owner ?? "?").slice(0, 10)}…). One-time setup by the owner of {ens.name}:</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <Btn small disabled={!!busy || !needGas} onClick={() => act("gas", async () => { const from = await fromOwner(); await sendSepolia(from, ens.operator, "0x", 50_000_000_000_000_000n); }, "Sent 0.05 Sepolia ETH to FlowVault's operator for name gas.")}>1 · Fund name gas {needGas ? "(0.05 ETH)" : `✓ ${ETH(ens.operatorEth)} ETH`}</Btn>
            <Btn small disabled={!!busy || needGas || !!ens.attachTx || !!ens.subregistry} onClick={() => act("prep", () => api("/api/agents", { op: "ens_prepare" }), "FlowVault's registry for your name is deployed. Attach it next.")}>{busy === "prep" ? "Deploying…" : `2 · Prepare ${ens.name}`}</Btn>
            <Btn small primary disabled={!!busy || !ens.attachTx} onClick={() => act("attach", async () => { const from = await fromOwner(); await sendSepolia(from, ens.attachTx.to, ens.attachTx.data); }, `${ens.name} now issues agent names.`)}>{busy === "attach" ? "Check MetaMask…" : "3 · Attach (you sign)"}</Btn>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--fvc-8A9285)" }}>FlowVault's operator {ens.operator} pays gas for names and holds only the registrar role on that registry; you keep every role and can revoke it.</div>
        </>
      ) : (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ fontSize: 13.5 }}>Name your fleet:</span>
          <input value={fleetLabel} onChange={(e) => setFleetLabel(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))} placeholder="aman" style={{ width: 120, padding: "6px 8px", borderRadius: 8, border: "1px solid var(--fvb-DDE1D4)", background: "var(--fvb-FFFFFF)", color: "inherit", fontSize: 13 }} />
          <span style={{ fontSize: 13.5, color: "var(--fvc-6F786B)" }}>.{ens.name}</span>
          <Btn small primary disabled={!!busy || fleetLabel.length < 3} onClick={() => withProgress(`Naming your fleet ${fleetLabel}.${ens.name}`, ["Deploying your fleet's registry (the subtree your agents live in)", "Registering the fleet name with its own resolver", "Registering a name for each agent, each with a resolver only that agent can edit"], async () => {
            const r = await api("/api/agents", { op: "ens_fleet", label: fleetLabel });
            return { lines: [{ label: "Fleet", value: r.fleet.name, href: `https://sepolia.app.ens.domains/${r.fleet.name}` }, ...r.named.map((n: string) => ({ label: "Agent", value: n, href: `https://sepolia.app.ens.domains/${n}` }))] };
          })}>Name my fleet</Btn>
        </div>
      )}
    </div>
  );
}

function EventRow({ e, agent, first }: { e: any; agent: any; first: boolean }) {
  const r = e.record;
  const label = agent?.label ?? (e.agentId === "faucet" ? "faucet" : "agent");
  let tone: "good" | "warn" | "bad" | "info" | "plain" = "plain", title = "", body: ReactNode = null;
  if (e.kind === "decision") {
    const v = r.policy.verdict;
    tone = r.proposal.action === "hold" ? "plain" : v === "pass" ? "info" : v === "approval" ? "warn" : "bad";
    title = r.proposal.action === "hold" ? "Decided to hold" : `Decided to buy with ${usdc(r.proposal.amountIn)} USDC (${(r.proposal.multBps / 100).toFixed(0)}% of plain)${v === "refused" ? ` · refused: ${r.policy.failed.join(", ")}` : v === "approval" ? " · needs your approval" : ""}`;
    body = <>
      <div>{r.why}</div>
      {r.rejected?.length ? <div style={{ marginTop: 4, color: "var(--fvc-8A9285)" }}>Turned down: {r.rejected.map((x: any) => `${x.option} (${x.reason})`).join("; ")}</div> : null}
      {r.paid ? <div style={{ marginTop: 4, color: "var(--fvc-8A9285)" }}>Paid {(Number(r.paid.amount) / 1e8).toFixed(2)} HBAR for data (x402 on Hedera): median {r.paid.median} from {r.paid.sources.map((x: any) => x.source).join(", ")} · <A href={txLink(r.paid.txId)}>payment</A></div> : null}
      <div style={{ marginTop: 4, color: "var(--fvc-8A9285)" }}>Input: HBAR ${r.inputs.price} from {r.inputs.source}{r.inputs.cross ? `, cross-checked ${r.inputs.cross.price.toFixed(5)} on ${r.inputs.cross.source}` : ""}</div>
    </>;
  } else if (e.kind === "outcome") {
    tone = r.status === "filled" ? "good" : r.status === "scheduled" ? "warn" : "bad";
    title = r.status === "filled" ? (String(r.note ?? "").startsWith("uniswap") ? `Filled on Uniswap: ${usdc(r.amountIn)} USDC → ${(Number(r.amountOut) / 1e18).toFixed(6)} ETH, sent to you` : `Filled: ${usdc(r.amountIn)} USDC → ${hbar(r.amountOut)} HBAR, sent to you`) : r.status === "refused_by_network" ? "Refused by Hedera: above your allowance" : r.status === "scheduled" ? "Waiting for your approval" : r.status === "expired" ? "Approval expired: nothing moved" : `Failed: ${r.note ?? ""}`;
    body = r.txIds?.length ? <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>{r.txIds.map((t: string, i: number) => <A key={t} href={t.startsWith("0x") ? `https://sepolia.etherscan.io/tx/${t}` : txLink(t)}>tx {i + 1}</A>)}</div> : null;
  } else if (e.kind === "lifecycle") {
    tone = r.event === "pruned" ? "bad" : "info";
    title = `${r.event[0].toUpperCase() + r.event.slice(1)}: ${r.reason}`;
  } else if (e.kind === "error") {
    tone = "bad"; title = `Couldn't run: ${e.note}`;
  } else {
    title = e.note ?? e.kind;
    body = e.txIds?.length ? <A href={txLink(e.txIds[0])}>transaction</A> : null;
  }
  return (
    <div style={{ display: "flex", gap: 14, padding: "12px 18px", borderTop: first ? "none" : "1px solid var(--fvb-E8EBE1)", alignItems: "flex-start" }}>
      <div style={{ width: 92, flexShrink: 0 }}><Chip tone={tone}>{e.kind === "decision" ? "DECISION" : e.kind === "outcome" ? "OUTCOME" : e.kind === "lifecycle" ? "FLEET" : e.kind === "error" ? "ERROR" : "INFO"}</Chip></div>
      <div style={{ flex: 1, minWidth: 0, fontSize: 13.5 }}>
        <div style={{ fontWeight: 600 }}>{label} · {title}</div>
        {body ? <div style={{ marginTop: 4, color: "var(--fvc-5B6458)", fontSize: 13 }}>{body}</div> : null}
      </div>
      <div style={{ fontSize: 12, color: "var(--fvc-8A9285)", textAlign: "right", flexShrink: 0 }}>
        <div>{ago(e.at)}</div>
        {e.hcs ? <A href={txLink(e.hcs.txId)}>HCS #{e.hcs.seq ?? "?"}</A> : null}
      </div>
    </div>
  );
}
