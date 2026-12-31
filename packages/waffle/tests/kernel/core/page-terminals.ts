/** The terminals of the page in a small kernel, made and used by the core that it has: Rust or TypeScript. */
import { F, FILE_ACCESS, G } from "../../../kernel/tables/layout.ts"
import { PtyFlag } from "../../../kernel/tables/termios.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { BYTES_AT_ONCE, PageCore } from "../../../kernel/core/page.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { TerminalsInRust } from "../../../kernel/core/terminals-in-rust.ts"
import type { Tables } from "../../../kernel/terminals/screen.ts"
import { Master, Y as TerminalRow } from "../../../kernel/tables/terminal.ts"
import { isOpen, terminalPlace, terminalWord } from "../audit/terminal-rows.ts"
import { comparisonKernel } from "../host-reply.ts"
import { terminalsOf } from "./with-terminals.ts"
export { isOpen, terminalWord } from "../audit/terminal-rows.ts"

const READ_WRITE = 3 << FILE_ACCESS
const [ROWS, COLUMNS] = [24, 80] as const

/** What the page has in Rust, in a kernel that has its core in Rust. */
interface InRust {
  readonly core: RustCore
  readonly terminals: Tables
}
const known = new WeakMap<Scheduler, InRust>()
function inRust(kernel: Scheduler): InRust | undefined {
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
export const pageSide = (kernel: Scheduler): Tables =>
  inRust(kernel)?.terminals ?? terminalsOf(comparisonKernel(kernel))
/** Makes a terminal of the page, and answers its number. One that is `unseen` has nobody who types. */
export function makeTerminal(kernel: Scheduler, isUnseen = false): number {
  const made = tryMaking(kernel, isUnseen)
  if (!Number.isInteger(made)) throw new Error(`no number for a terminal: ${made}`)
  if (made >= 0 && !isOpen(kernel, made)) throw new Error(`terminal ${made} was not made`)
  return made
}
function tryMaking(kernel: Scheduler, isUnseen: boolean): number {
  const rust = inRust(kernel)?.core
  if (rust) return rust.makeTerminal(ROWS, COLUMNS, 0, isUnseen)
  const owner = comparisonKernel(kernel)
  return owner.update(() => terminalsOf(owner).createForPage(ROWS, COLUMNS, 0, isUnseen))
}
/** Opens the side that programs have. With `takes` it becomes the terminal of the caller's session, when that has none. */
export function openSide(kernel: Scheduler, slot: number, terminal: number, takes = true): number {
  const fd = tryOpening(kernel, slot, terminal, takes)
  if (!Number.isInteger(fd)) throw new Error(`no descriptor for terminal ${terminal}: ${fd}`)
  if (fd >= 0 && kernel.fileWord(kernel.file(slot, fd), F.Target) !== terminal)
    throw new Error(`descriptor ${fd} is not for terminal ${terminal}`)
  return fd
}
function tryOpening(kernel: Scheduler, slot: number, terminal: number, takes: boolean): number {
  const rust = inRust(kernel)?.core
  if (rust) return rust.openSide(slot, terminal, takes ? 0 : PtyFlag.NOCTTY)
  const owner = comparisonKernel(kernel)
  return owner.update(() => terminalsOf(owner).open(slot, terminal, READ_WRITE, 0, takes))
}
/** Two changes, as the page makes them: a terminal, and then a descriptor for the side that programs have. */
export function makeForPage(kernel: Scheduler, slot: number, takes = true): number {
  const made = makeTerminal(kernel)
  return made < 0 ? made : openSide(kernel, slot, made, takes)
}
/**
 * The page takes one piece of what was printed and not seen: `BYTES_AT_ONCE` in Rust, and up to `most` in TypeScript. With less than
 * that the terminal is over.
 */
export function takeRest(
  kernel: Scheduler,
  slot: number,
  terminal: number,
  most: number,
): Uint8Array {
  const rust = inRust(kernel)?.core
  if (!rust) return takeAll(kernel, terminal, most)
  const piece = rust.takeRest(slot, terminal)
  if (!piece) throw new Error(`no answer for the rest of terminal ${terminal}`)
  if (piece.length < BYTES_AT_ONCE) mustBeOver(kernel, terminal)
  return piece
}
function takeAll(kernel: Scheduler, terminal: number, most: number): Uint8Array {
  const owner = comparisonKernel(kernel)
  const terminals = terminalsOf(owner)
  const piece = new Uint8Array(most)
  const count = owner.update(() => {
    const taken = terminals.line(terminal).takeOutput(piece)
    terminals.hangUp(terminal)
    return taken
  })
  mustBeOver(kernel, terminal)
  return piece.subarray(0, count)
}
function mustBeOver(kernel: Scheduler, terminal: number): void {
  if (terminalWord(kernel, terminal, TerminalRow.Master) !== Master.NOBODY)
    throw new Error(`terminal ${terminal} is not hung up`)
}
/** The page types without the lock, and nobody has looked at these keys yet. */
export function typesUnseen(kernel: Scheduler, terminal: number, keys: Uint8Array): void {
  const count = tryTyping(kernel, terminal, keys)
  if (count !== keys.length) throw new Error(`typed ${count} of ${keys.length} keys`)
}
function tryTyping(kernel: Scheduler, terminal: number, keys: Uint8Array): number {
  const rust = inRust(kernel)?.core
  return rust
    ? rust.typeKeys(terminal, keys)
    : terminalsOf(comparisonKernel(kernel)).line(terminal).type(keys)
}
/** A note for whoever has the lock: the page has done something with this terminal. */
export const leaveNote = ({ words }: Pick<Scheduler, "words">, terminal: number): number =>
  Atomics.or(words, G.Notes, 1 << terminal)
/** The page changes a word while somebody else has the lock, and leaves a note for them. */
export function pageAsks(
  kernel: Pick<Scheduler, "words">,
  terminal: number,
  word: number,
  value: number,
): void {
  Atomics.store(kernel.words, terminalPlace(terminal, word), value)
  leaveNote(kernel, terminal)
}
/**
 * Stages a terminal on which nobody types any more, before anybody waits for it. A page says that only of one that it makes, see
 * `isUnseen`, so no core has a call for one that a program has made.
 */
export function endInput(kernel: Pick<Scheduler, "words">, terminal: number): void {
  if (!isOpen(kernel, terminal)) throw new Error(`no terminal ${terminal}`)
  Atomics.store(kernel.words, terminalPlace(terminal, TerminalRow.InputOver), 1)
}
