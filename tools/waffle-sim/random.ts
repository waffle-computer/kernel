import { prngSplitMix64 } from "ts-seedrandom"

/** An unsigned 64-bit seed. Every choice of a run comes from it. */
export type Seed = bigint

const SEED_BITS = 64
const SEED_BYTES = SEED_BITS / 8
const SEED_HEX_DIGITS = SEED_BITS / 4

export function parseSeed(text: string): Seed {
  if (!/^(0x[0-9a-f]+|\d+)$/i.test(text)) throw new Error(`Not a seed: ${text}`)
  const seed = BigInt(text)
  if (seed !== BigInt.asUintN(SEED_BITS, seed)) throw new Error(`Seed exceeds 64 bits: ${text}`)
  return seed
}

export function formatSeed(seed: Seed): string {
  return `0x${seed.toString(16).padStart(SEED_HEX_DIGITS, "0")}`
}

/** The first 64 bits of SHA-256 over the seed and the stream's name. */
function streamState(seed: Seed, name: string): bigint {
  const seedBytes = new DataView(new ArrayBuffer(SEED_BYTES))
  seedBytes.setBigUint64(0, seed)
  const digest = new Bun.CryptoHasher("sha256").update(seedBytes.buffer).update(name).digest()
  return digest.readBigUInt64BE()
}

/** One named source of numbers. Draws from one stream never move another. */
export class RandomStream {
  private readonly draw: ReturnType<typeof prngSplitMix64>

  constructor(seed: Seed, name: string) {
    this.draw = prngSplitMix64(0, { s: streamState(seed, name) })
  }

  /** A double in [0, 1). */
  fraction(): number {
    return this.draw()
  }

  /** An integer in [0, bound). */
  below(bound: number): number {
    return Math.floor(this.draw() * bound)
  }

  int32(): number {
    return this.draw.int32()
  }

  fill(bytes: Uint8Array): void {
    for (let at = 0; at < bytes.length; at += 1) bytes[at] = this.below(256)
  }
}
