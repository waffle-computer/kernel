/** What the folder's calls see of the program that makes them, and how they answer. */
import { FILESTAT_BYTES, FILESTAT_EXT_BYTES, writeStat } from "../../../abi/results.ts"
import type { Stat } from "../../../abi/calls.ts"
import { EFAULT, type Guest, writeByteString } from "../../../abi/wire.ts"
import { GoesOn } from "../../../core/shared-numbers.ts"

export interface Called {
  /** Good from `begin` until the call is over. */
  readonly guest: Guest
  /** Each call begins with this. It answers which process or thread makes the call. */
  begin(): number
  /** The call has moved so many bytes, so the turn of its program is over sooner. */
  moves(bytes: number): void
}
/** All that says how a path goes on is below this, and all errnos are above it. */
const ONWARD = GoesOn.ANEW | GoesOn.FIRST_PATH | GoesOn.SECOND_PATH
/** What the bridge hears: 0 or a positive errno, or how a path goes on, as it is. */
export function said(result: number): number {
  if (result >= 0) return 0
  return result <= ONWARD ? result : -result
}

const WORD_BYTES = 4
/** Tells the program a number, such as how many bytes were moved. */
export function tellWord({ guest }: Called, out: number, value: number): number {
  if (!guest.holds(out >>> 0, WORD_BYTES)) return EFAULT
  guest.view.setUint32(out >>> 0, value, true)
  return 0
}
/** With all that Waffle's libc asks for, or only what Preview 1 has. */
export function tellStat({ guest }: Called, out: number, stat: Stat, isWhole: boolean): number {
  if (!guest.holds(out >>> 0, isWhole ? FILESTAT_EXT_BYTES : FILESTAT_BYTES)) return EFAULT
  return writeStat(guest.view, out >>> 0, stat, isWhole)
}
/** As much of a text as there is room for, and how much that is. */
export function tellText(
  program: Called,
  text: string,
  to: number,
  room: number,
  out: number,
): number {
  const { guest } = program
  const count = Math.min(room >>> 0, text.length)
  if (!guest.holds(to >>> 0, count)) return EFAULT
  writeByteString(text, guest.bytes, to >>> 0, count)
  return tellWord(program, out, count)
}
