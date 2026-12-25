/**
 * The option `preparedReceipts`: programs that the page vouches for although it doesn't install them. It writes them into
 * files itself, or a package manager does, and each file with exactly these bytes runs as the build made it.
 */
import {
  readPreparedReceipt,
  type PreparedReceipt,
} from "../../../../core/wasi/prepared-receipt.ts"
import { NONE } from "../../../core.ts"
import { wordsOf } from "../../../late/source.ts"
import type { SystemImage } from "../../../late/system-image.ts"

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
    known.set(sha256, receipt)
  }
  return Array.from(known.values())
}
/** Each was read by the same code, so equal ones have their keys in the same order. */
const isSame = (one: PreparedReceipt, other: PreparedReceipt): boolean =>
  JSON.stringify(one) === JSON.stringify(other)

/** Before the first command, and before the page can write a file. */
export function vouchForAll(image: SystemImage, receipts: readonly PreparedReceipt[]): void {
  for (const { output } of receipts) {
    const source = wordsOf(output.sha256)
    // Every Worker has the system's own programs already, and vouches for them.
    if (image.find(source) !== NONE) continue
    if (image.vouched.add(source, output.bytes) === NONE)
      throw new RangeError("preparedReceipts has more programs than the kernel can know")
  }
}
