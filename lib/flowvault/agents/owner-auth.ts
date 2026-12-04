// Owner sign-in for the agent fleet: the owner proves their Hedera account by signing a one-time message in their
// wallet (HashPack, hedera_signMessage). We check the signature against the account's CURRENT public key from the
// mirror node. Wallets sign the prefixed form "\x19Hedera Signed Message:\n<len><message>"; the raw form is also
// accepted for wallets that sign the bytes as given.
import "./protobuf-fix.ts";
import { PublicKey } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import { mirror } from "./mirror.ts";

export const prefixed = (message: string) => "\x19Hedera Signed Message:\n" + new TextEncoder().encode(message).length + message;

export function challengeText(account: string, nonce: string, at: number) {
  return `FlowVault: sign in as ${account} to manage your agent fleet.\nThis costs nothing and moves nothing.\nNonce: ${nonce}\nIssued: ${new Date(at).toISOString()}`;
}

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const fromHex = (s: string) => Uint8Array.from(s.replace(/^0x/, "").match(/../g) ?? [], (h) => parseInt(h, 16));

/** Signatures out of a wallet's answer: a base64 SignatureMap (WalletConnect), or a bare hex/base64 signature. */
export function signaturesFrom(answer: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  const s = answer.trim();
  if (/^(0x)?[0-9a-f]+$/i.test(s) && s.replace(/^0x/, "").length % 2 === 0) out.push(fromHex(s));
  try {
    const bytes = fromB64(s);
    try {
      const map = proto.SignatureMap.decode(bytes);
      for (const p of map.sigPair ?? []) {
        const sig = p.ed25519 ?? p.ECDSASecp256k1 ?? null;
        if (sig?.length) out.push(sig);
      }
    } catch { /* not a SignatureMap */ }
    if (bytes.length === 64) out.push(bytes);
  } catch { /* not base64 */ }
  return out;
}

export function verifyWith(publicKey: PublicKey, message: string, answer: string) {
  const forms = [new TextEncoder().encode(prefixed(message)), new TextEncoder().encode(message)];
  for (const sig of signaturesFrom(answer)) for (const m of forms) {
    try { if (publicKey.verify(m, sig)) return true; } catch { /* wrong length for this key type */ }
  }
  return false;
}

export async function verifyOwner(account: string, message: string, answer: string) {
  const a = await mirror(`/api/v1/accounts/${account}`);
  const k = a.key;
  if (!k || (k._type !== "ED25519" && k._type !== "ECDSA_SECP256K1")) throw new Error("This account has a key FlowVault can't check (threshold or key list). Use a single-key account.");
  const pk = k._type === "ED25519" ? PublicKey.fromStringED25519(k.key) : PublicKey.fromStringECDSA(k.key);
  return verifyWith(pk, message, answer);
}
