import type { Size } from "../../own/terminals.ts"
import type { OpenTerminalOptions } from "../../types/terminals.ts"

const Usual = { COLS: 80, ROWS: 24 } as const
/** The kernel keeps each in 16 bits, as Linux does. */
const MOST = 0xffff

export function sizeOf(options: OpenTerminalOptions = {}): Size {
  if (typeof options !== "object" || options === null)
    throw new TypeError("Terminal options must be an object")
  return checked(options.cols ?? Usual.COLS, options.rows ?? Usual.ROWS)
}
export function checked(cols: number, rows: number): Size {
  check("cols", cols)
  check("rows", rows)
  return { cols, rows }
}
function check(name: keyof Size, value: number): void {
  if (Number.isInteger(value) && value >= 1 && value <= MOST) return
  throw new RangeError(`Terminal ${name} must be an integer between 1 and ${MOST}`)
}
