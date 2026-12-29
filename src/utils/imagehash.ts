import { createHash } from "node:crypto";

export const HASH_DISTANCE = 8;

export function dHashFromGray(width: number, height: number, pixels: Uint8Array): string {
  let bits = 0n;
  let bit = 0n;
  const rows = Math.min(height, 8);
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const left = pixels[y * width + x] ?? 0;
      const right = pixels[y * width + x + 1] ?? 0;
      if (left > right) bits |= 1n << bit;
      bit += 1n;
    }
  }
  return bits.toString(16).padStart(16, "0");
}

export function hammingHex(left: string, right: string): number {
  let diff = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let count = 0;
  while (diff) {
    count += Number(diff & 1n);
    diff >>= 1n;
  }
  return count;
}

export function sameShot(left: string, right: string): boolean {
  if (left === right) return true;
  if (left.startsWith("d:") && right.startsWith("d:")) {
    return hammingHex(left.slice(2), right.slice(2)) <= HASH_DISTANCE;
  }
  return false;
}

async function gray9x8(bytes: Buffer): Promise<Uint8Array | null> {
  try {
    const loaded = await import("sharp");
    const sharp = loaded.default;
    const raw = await sharp(bytes, {limitInputPixels:25000000}).rotate().resize(9, 8, { fit: "fill" }).grayscale().raw().toBuffer();
    return new Uint8Array(raw);
  } catch {
    return null;
  }
}

export async function fingerprint(bytes: Buffer): Promise<string> {
  const gray = await gray9x8(bytes);
  if (gray && gray.length >= 9 * 8) return `d:${dHashFromGray(9, 8, gray)}`;
  return `s:${createHash("sha256").update(bytes).digest("hex")}`;
}
