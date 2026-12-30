/** What happens when the page vouches for a program, whichever way it was named. */
import type { PreparedReceipt } from "../../../../core/wasi/prepared-receipt.ts"
import { NONE } from "../../../tables/layout.ts"
import type { Machine } from "../page.ts"
import type { Contents } from "./places.ts"

/** Then every Worker runs it as it is, also if it forks or has threads. Answers its number, or `NONE` when the kernel can know no more programs. */
export function vouchFor(
  { image, placeCopies, remember }: Pick<Machine, "image" | "placeCopies" | "remember">,
  { source, size }: Contents,
  { copies }: PreparedReceipt,
): number {
  // Every Worker has the system's own programs already, and vouches for them.
  const own = image.find(source)
  const number = own === NONE ? image.vouched.add(source, size) : own
  if (number === NONE) return NONE
  if (copies) placeCopies(number, copies)
  remember({ source, size })
  return number
}
