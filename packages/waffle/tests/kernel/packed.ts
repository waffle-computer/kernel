/** Programs packed for the tests as the program build packs them, but without a build. */
import {
  type CopyMaker,
  pack,
  type PackedProgram,
  type PackOptions,
} from "../../kernel/worker/pack.ts"
import { loadWafflifyCopies } from "../../interrupt/wafflify-prepare.ts"

type Bytes = Uint8Array<ArrayBuffer>
/** Up to this many bytes, so none: all copies are files. */
export const APART = { insideBytes: 0 } as const

/** A C program that forks from two functions. The program build is told of one. The other build of it has threads. */
export const TWO_WAYS = "two-ways"
export const TWO_WAYS_THREADS = "two-ways-threads"

export const sha256Of = (source: Bytes): string =>
  new Bun.CryptoHasher("sha256").update(source).digest("hex")

let copier: Promise<CopyMaker> | undefined
export async function packed(
  id: string,
  source: Bytes,
  options: Pick<PackOptions, "usual" | "checked" | "insideBytes"> = {},
): Promise<PackedProgram> {
  copier ??= loadWafflifyCopies()
  return pack(source, await copier, { ...options, id, hash: sha256Of })
}
