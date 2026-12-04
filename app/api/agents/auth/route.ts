// Agent fleet sign-in with a Hedera wallet. POST op=challenge {account} → a message to sign; op=prove {challengeId,
// signature} → the session is bound to that account for 7 days; op=signout. GET → who this browser is signed in as.
import { z } from "zod";
import { session, mutation, json, failure } from "@/lib/flowvault/store";
import { challengeText, verifyOwner } from "@/lib/flowvault/agents/owner-auth";
import { bindOwner, boundOwner, challengeAdd, challengeTake, unbindOwner } from "@/lib/flowvault/agents/store";

const body = z.discriminatedUnion("op", [
  z.object({ op: z.literal("challenge"), account: z.string().regex(/^0\.0\.\d{1,12}$/) }).strict(),
  z.object({ op: z.literal("prove"), challengeId: z.string().uuid(), signature: z.string().min(16).max(4096) }).strict(),
  z.object({ op: z.literal("signout") }).strict(),
]);

export async function GET(r: Request) {
  try {
    const s = await session(r);
    return json({ owner: await boundOwner(s.sessionId) }, s.cookie);
  } catch (e) {
    return failure(e);
  }
}

export async function POST(r: Request) {
  try {
    mutation(r);
    const s = await session(r);
    const b = body.parse(await r.json());
    if (b.op === "signout") {
      await unbindOwner(s.sessionId);
      return json({ owner: null }, s.cookie);
    }
    if (b.op === "challenge") {
      const message = challengeText(b.account, crypto.randomUUID(), Date.now());
      const challengeId = await challengeAdd(s.sessionId, b.account, message);
      return json({ challengeId, message }, s.cookie);
    }
    const c = await challengeTake(b.challengeId, s.sessionId);
    if (!c) throw new Error("That sign-in request expired. Try again.");
    if (!(await verifyOwner(c.account, c.message, b.signature))) throw new Error("The signature doesn't match this account's key.");
    await bindOwner(s.sessionId, c.account);
    return json({ owner: c.account }, s.cookie);
  } catch (e) {
    return failure(e);
  }
}
