/** Programs packed for the tests as the program build packs them, but without a build. */
import {
  type CopyMaker,
  pack,
  type PackedProgram,
  type PackOptions,
} from "../../kernel/worker/pack.ts"
import { loadWafflifyCopies } from "../../interrupt/wafflify-prepare.ts"

type Bytes = Uint8Array<ArrayBuffer>
/**
 * The functions that were on the stack of one build of a program when it forked, by their place in its
 * `RewindMap.closures`. In another build they have other numbers. A recipe has their names instead.
 */
export interface ForkList {
  /** The SHA-256 of that program. */
  readonly build: string
  readonly functions: readonly number[]
}
export interface PackTestOptions extends Pick<PackOptions, "checked" | "insideBytes"> {
  readonly list?: ForkList | undefined
}
/** These functions are on the stack for `x=$(...)`, and not for `(...)`. */
export const FOR_SUBSTITUTION = { dash: 14, bash: 596 } as const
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
  { list, ...options }: PackTestOptions = {},
): Promise<PackedProgram> {
  if (list && list.build !== sha256Of(source))
    throw new Error(`the list of ${id} is for another build`)
  copier ??= loadWafflifyCopies()
  return pack(source, await copier, { ...options, id, hash: sha256Of, usual: list?.functions })
}
