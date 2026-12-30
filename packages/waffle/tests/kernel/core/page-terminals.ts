/** The terminals of the page in a small kernel, made and used by the core that it has: Rust or TypeScript. */
import { FILE_ACCESS, G } from "../../../kernel/tables/layout.ts"
import { PtyFlag } from "../../../kernel/tables/termios.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { PageCore } from "../../../kernel/core/page.ts"
import { TerminalsInRust } from "../../../kernel/core/terminals-in-rust.ts"
import type { Tables } from "../../../kernel/terminals/screen.ts"
import type { Kernel } from "../core.ts"
import { Y as TerminalRow } from "../../../kernel/tables/terminal.ts"
import { terminalPlace } from "../audit/terminal-rows.ts"
import { terminalsOf } from "./with-terminals.ts"
export { isOpen, terminalWord } from "../audit/terminal-rows.ts"

const READ_WRITE = 3 << FILE_ACCESS
const [ROWS, COLUMNS] = [24, 80] as const

/** What the page has in Rust, in a kernel that has its core in Rust. */
interface InRust {
  readonly core: RustCore
  readonly terminals: Tables
}
const known = new WeakMap<Kernel, InRust>()
function inRust(kernel: Kernel): InRust | undefined {
  const { core } = kernel
  if (!(core instanceof RustCore)) return undefined
  const seen = known.get(kernel)
  if (seen) return seen
  const fail = (error: unknown): never => {
    throw error
  }
  const page = new PageCore(kernel, core.modules, fail, () => core)
  const made = { core, terminals: new TerminalsInRust(page) }
  known.set(kernel, made)
  return made
}
/** What the page does with its terminals at any time, in the core that this kernel has. */
export const pageSide = (kernel: Kernel): Tables => inRust(kernel)?.terminals ?? terminalsOf(kernel)
/** Makes a terminal of the page, and answers its number. One that is `unseen` has nobody who types. */
export function makeTerminal(kernel: Kernel, isUnseen = false): number {
  const rust = inRust(kernel)?.core
  if (rust) return rust.makeTerminal(ROWS, COLUMNS, 0, isUnseen)
  return kernel.update(() => terminalsOf(kernel).createForPage(ROWS, COLUMNS, 0, isUnseen))
}
/** Opens the side that programs have. With `takes` it becomes the terminal of the caller's session, when that has none. */
export function openSide(kernel: Kernel, slot: number, terminal: number, takes = true): number {
  const rust = inRust(kernel)?.core
  if (rust) return rust.openSide(slot, terminal, takes ? 0 : PtyFlag.NOCTTY)
  return kernel.update(() => terminalsOf(kernel).open(slot, terminal, READ_WRITE, 0, takes))
}
/** Two changes, as the page makes them: a terminal, and then a descriptor for the side that programs have. */
export function makeForPage(kernel: Kernel, slot: number, takes = true): number {
  const made = makeTerminal(kernel)
  return made < 0 ? made : openSide(kernel, slot, made, takes)
}
/** The page takes the rest of what was printed, up to `most` bytes, and with less than that the terminal is over. */
export function takeRest(kernel: Kernel, slot: number, terminal: number, most: number): void {
  const rust = inRust(kernel)?.core
  if (rust) return void rust.takeRest(slot, terminal)
  const terminals = terminalsOf(kernel)
  kernel.update(() => {
    terminals.line(terminal).takeOutput(new Uint8Array(most))
    terminals.hangUp(terminal)
  })
}
/** The page types without the lock, and nobody has looked at these keys yet. */
export function typesUnseen(kernel: Kernel, terminal: number, keys: Uint8Array): void {
  const rust = inRust(kernel)?.core
  if (rust) rust.typeKeys(terminal, keys)
  else terminalsOf(kernel).line(terminal).type(keys)
}
/** A note for whoever has the lock: the page has done something with this terminal. */
export const leaveNote = ({ words }: Kernel, terminal: number): number =>
  Atomics.or(words, G.Notes, 1 << terminal)
/** The page changes a word while somebody else has the lock, and leaves a note for them. */
export function pageAsks(kernel: Kernel, terminal: number, word: number, value: number): void {
  Atomics.store(kernel.words, terminalPlace(terminal, word), value)
  leaveNote(kernel, terminal)
}
/** Nobody types any more. A starter that collects what a program prints says so. */
export const endInput = (kernel: Kernel, terminal: number): void =>
  kernel.update(() => kernel.set(terminalPlace(terminal, TerminalRow.InputOver), 1))
