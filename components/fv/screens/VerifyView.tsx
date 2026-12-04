"use client";
/* eslint-disable @typescript-eslint/no-explicit-any -- verification JSON */
// Verify: anyone can check an agent fleet from public Hedera data, in this browser. It reads the HCS topic and the
// mirror node directly (not FlowVault's server), recomputes every record hash and score, and checks that each trade
// reached consensus after the decision that justified it.
import { useEffect, useState, type ReactNode } from "react";
import { verifyTopic, type FleetVerification } from "@/lib/flowvault/agents/verify";

const HS = "https://hashscan.io/testnet";
const usdc = (n: string | null) => (n ? (Number(n) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 }) : "—");
const A = ({ href, children }: { href: string; children: ReactNode }) => <a href={href} target="_blank" rel="noreferrer" style={{ color: "var(--fvc-3F6B3C)", textDecoration: "none", borderBottom: "1px dotted var(--fvb-9DB48C)" }}>{children}</a>;
const card = { background: "var(--fvb-FFFFFF)", border: "1px solid var(--fvb-E3E6DB)", borderRadius: "16px", padding: "18px 20px" } as const;
const CHECK_NAMES: Record<string, string> = { decision_first: "Decision before trade", linked: "Every outcome matches a decision", single_writer: "One writer on the topic" };
const tsDate = (ts: string | null) => (ts ? new Date(Number(ts.split(".")[0]) * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "—");

export function VerifyView() {
  const [topic, setTopic] = useState("");
  const [res, setRes] = useState<FleetVerification | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (t: string) => {
    setBusy(true); setErr(null); setRes(null);
    try { setRes(await verifyTopic(t.trim())); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  useEffect(() => { const t = new URL(window.location.href).searchParams.get("topic"); if (t) { setTopic(t); void run(t); } }, []);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, paddingBottom: 40 }}>
      <div>
        <span style={{ fontSize: 11, letterSpacing: ".2em", fontWeight: 600, color: "var(--fvc-6F786B)" }}>VERIFY · NO SIGN-IN · PUBLIC DATA ONLY</span>
        <h1 style={{ margin: "12px 0 0", fontSize: "clamp(30px,5vw,46px)", fontWeight: 500, letterSpacing: "-0.035em", lineHeight: 1.06 }}>Don't trust the scoreboard. Recompute it.</h1>
        <p style={{ margin: "12px 0 0", fontSize: 15.5, color: "var(--fvc-5B6458)", maxWidth: 780 }}>
          This page reads an agent fleet's Hedera Consensus Service topic and the Hedera mirror node straight from your browser. It recomputes each record's hash and each agent's score, and checks that every trade reached consensus after the decision that justified it.
        </p>
      </div>
      <div style={{ ...card, display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
        <input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="HCS topic id, e.g. 0.0.11726806" style={{ flex: 1, minWidth: 220, padding: "9px 12px", borderRadius: 10, border: "1px solid var(--fvb-DDE1D4)", background: "var(--fvb-FFFFFF)", color: "inherit", fontSize: 14 }} />
        <button onClick={() => run(topic)} disabled={busy || !topic} style={{ padding: "9px 16px", borderRadius: 10, border: "1px solid var(--fvb-2A4034)", background: "var(--fvb-2A4034)", color: "#fff", fontWeight: 600, cursor: "pointer" }}>{busy ? "Reading Hedera…" : "Verify"}</button>
      </div>
      {err ? <div style={{ ...card, borderColor: "var(--fvb-EBCFC8)" }}>{err}</div> : null}
      {res ? (
        <>
          <div style={{ fontSize: 13.5, color: "var(--fvc-5B6458)" }}>
            <A href={`${HS}/topic/${res.topic}`}>Topic {res.topic}</A> · {res.messages} messages · written by {res.writers.map((w) => <A key={w} href={`${HS}/account/${w}`}>{w}</A>)} · checked {new Date(res.checkedAt).toLocaleTimeString()}
          </div>
          {res.agents.map((a) => (
            <div key={a.agent} style={{ ...card, display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
                <div style={{ fontSize: 17, fontWeight: 650 }}>{a.label ?? a.agent.slice(0, 8)}</div>
                {a.account ? <A href={`${HS}/account/${a.account}`}>{a.account}</A> : null}
                <span style={{ fontSize: 12.5, color: "var(--fvc-8A9285)" }}>{a.decisions} decisions · {a.outcomes} outcomes{a.state ? ` · last fleet event: ${a.state}` : ""}</span>
              </div>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                {a.checks.map((c) => (
                  <div key={c.id} title={c.detail} style={{ padding: "8px 12px", borderRadius: 10, background: c.ok ? "var(--fvb-E2EAD6)" : "var(--fvb-F6E3DE)", color: c.ok ? "var(--fvc-3F6B3C)" : "var(--fvc-9A3F32)", fontSize: 13, fontWeight: 600 }}>
                    {c.ok ? "✓" : "✕"} {CHECK_NAMES[c.id]} <span style={{ fontWeight: 400 }}>· {c.detail}</span>
                  </div>
                ))}
              </div>
              <div style={{ fontSize: 14 }}>
                {a.score.status === "scored"
                  ? <>Recomputed score: <b>{a.score.edgeBps! > 0 ? "+" : ""}{a.score.edgeBps} bps</b> vs plain DCA (average cost {a.score.avgCost?.toFixed(5)} vs {a.score.benchAvgCost?.toFixed(5)}), {a.score.fills} fills over {a.score.cycles} cycles.</>
                  : <>Not enough data to score yet ({a.score.cycles}/8 cycles, {a.score.fills}/4 fills).</>}
              </div>
              {a.trades.length ? (
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
                    <thead><tr style={{ textAlign: "left", color: "var(--fvc-8A9285)" }}><th style={{ padding: "6px 8px" }}>Decision (HCS)</th><th style={{ padding: "6px 8px" }}>Outcome</th><th style={{ padding: "6px 8px" }}>Transactions (consensus time)</th></tr></thead>
                    <tbody>
                      {a.trades.slice(0, 25).map((t) => (
                        <tr key={t.decisionSeq} style={{ borderTop: "1px solid var(--fvb-E8EBE1)", verticalAlign: "top" }}>
                          <td style={{ padding: "8px", maxWidth: 360 }}><div>#{t.decisionSeq} · {tsDate(t.decisionAt)}</div><div style={{ color: "var(--fvc-6F786B)" }}>{t.why}</div></td>
                          <td style={{ padding: "8px", whiteSpace: "nowrap" }}>{t.status} · {usdc(t.amountIn)} USDC</td>
                          <td style={{ padding: "8px" }}>{t.txs.map((x) => <div key={x.id}><A href={x.url}>{x.id}</A> {x.at ? `· ${tsDate(x.at)}` : ""} {x.afterDecision === true ? "✓ after" : x.afterDecision === false ? "✕ BEFORE" : ""}</div>)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}
