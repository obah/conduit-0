import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "provider-signature";

const mac = (secret: string, t: number, raw: string) =>
  createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");

export function signPayload(
  secret: string,
  rawBody: string,
  t = Math.floor(Date.now() / 1000),
): string {
  return `t=${t},v1=${mac(secret, t, rawBody)}`;
}

export function verifySignature(
  secret: string,
  rawBody: string,
  header: string | undefined,
  toleranceSec = 300,
  nowMs = Date.now(),
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return false;
  if (Math.abs(nowMs / 1000 - t) > toleranceSec) return false; // stops replays of old captures
  const expected = Buffer.from(mac(secret, t, rawBody), "hex");
  const got = Buffer.from(parts.v1, "hex");
  return got.length === expected.length && timingSafeEqual(got, expected);
}
