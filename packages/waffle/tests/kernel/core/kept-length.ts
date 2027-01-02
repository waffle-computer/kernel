/** The one file whose length a call of a thread changes in several steps, and what owns it. Only this file looks at the sign of the word. */
import { P } from "../../../kernel/tables/layout.ts"
import type { World } from "../world.ts"

export const Owner = {
  Nothing: "nothing",
  /** A `truncate` by its name, which has cut a part. */
  ToCut: "a cut",
  /** A resize that has charged pages behind the end. */
  Charged: "charged pages",
} as const
interface Kept {
  readonly owner: (typeof Owner)[keyof typeof Owner]
  /** The row of the file, or 0. */
  readonly row: number
}
export function keptIn(word: number): Kept {
  if (word === 0) return { owner: Owner.Nothing, row: 0 }
  return { owner: word > 0 ? Owner.ToCut : Owner.Charged, row: Math.abs(word) }
}
export const keptBy = (kernel: World["kernel"], slot: number): Kept =>
  keptIn(kernel.proc(slot, P.Cuts))
/** For a test that stands for the first step of such a `truncate`. */
export const wordOf = ({ toCut }: { readonly toCut: number }): number => toCut
