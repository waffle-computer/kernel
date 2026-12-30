/**
 * The option `preparedReceipts`: programs that the page vouches for although it doesn't install them. It writes them into
 * files itself, or a package manager does, and each file with exactly these bytes runs as the build made it.
 */
import {
  readPreparedReceipt,
  type PreparedReceipt,
} from "../../../../core/wasi/prepared-receipt.ts"
import { wordsOf } from "../../../late/source.ts"
import { NONE } from "../../../tables/layout.ts"
import type { Machine } from "../page.ts"
import { vouchFor } from "./vouching.ts"

/** Checked and copied at once, so a wrong one fails before anything starts, and a later change of the page's array means nothing. */
export function receiptsOf(given: unknown = []): readonly PreparedReceipt[] {
  if (!Array.isArray(given)) throw new TypeError("preparedReceipts must be an array")
  const known = new Map<string, PreparedReceipt>()
  for (const one of given) {
    const receipt = readPreparedReceipt(one)
    const { sha256 } = receipt.output
    const other = known.get(sha256)
    if (other && !isSame(other, receipt))
      throw new TypeError(`Conflicting prepared receipts for output ${sha256}`)
    // Two packages can have the same program, each with files of its own.
    if (!other?.copies) known.set(sha256, receipt)
  }
  return Array.from(known.values())
}
/** Each was read by the same code, so equal ones have their keys in the same order. */
const isSame = (one: PreparedReceipt, other: PreparedReceipt): boolean =>
  JSON.stringify({ ...one, copies: [] }) === JSON.stringify({ ...other, copies: [] })

/** Before the first command, and before the page can write a file. */
export function vouchForAll(
  machine: Pick<Machine, "image" | "placeCopies" | "remember">,
  receipts: readonly PreparedReceipt[],
): void {
  for (const receipt of receipts) {
    const { sha256, bytes } = receipt.output
    if (vouchFor(machine, { source: wordsOf(sha256), size: bytes }, receipt) === NONE)
      throw new RangeError("preparedReceipts has more programs than the kernel can know")
  }
}
