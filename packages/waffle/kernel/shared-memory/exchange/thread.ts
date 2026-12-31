import type { Exchange, ExchangeValues, NotedProgram } from "./contract.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"
import type { Guest } from "../../abi/guest.ts"

export const VECTOR = 16
const NO_NEWS = 0
const UNSEEN = 0n

/** The kernel supplies the effective twin, zero for a mapping that is only readable. */
export interface MappingRange {
  readonly copy: number
  readonly twin: number
  readonly bytes: number
}

export interface Selection extends MappingRange {
  readonly brought: number
}

export interface Mapping extends Selection {
  readonly seen: bigint
  readonly alone: boolean
}

export type Workspace =
  | { readonly program: NotedProgram; readonly thread: number }
  | { readonly room: number }

function workspace(space: Workspace, { layout, absent }: ExchangeValues) {
  if ("room" in space)
    return { notes: absent, room: space.room, start: space.room, size: layout.room }
  const { program, thread } = space
  if (!Number.isInteger(thread) || thread < 0 || thread >= layout.threads)
    throw new RangeError("No exchange room for this thread")
  const notes = program.store_notes.value >>> 0
  const start = notes - layout.header
  if (start <= 0) throw new RangeError("Missing store note header")
  const room = notes + layout.bytes + thread * layout.room
  const size = layout.header + layout.bytes + layout.threads * layout.room
  return { notes, room, start, size }
}

function fits(at: number, bytes: number, limit: number, alignment: number): boolean {
  return Number.isInteger(at) && at >= 0 && at % alignment === 0 && at + bytes <= limit
}

export function threadOf(guest: Guest, space: Workspace, loops: Exchange, values: ExchangeValues) {
  const { memory } = guest
  const { layout, absent } = values
  const { notes, room, start, size } = workspace(space, values)
  const turn = "program" in space ? space.program.note_turn : undefined
  // Kept here, because the program can write its own word.
  let entered = 0
  if (!fits(start, size, guest.bytes.length, VECTOR))
    throw new RangeError("Invalid exchange workspace")

  function limit(): number {
    const end = guest.bytes.length
    if (guest.memory !== memory || end < start + size)
      throw new RangeError("Exchange workspace left the program")
    return end
  }

  function mapped(at: number, length: number, end: number): boolean {
    return fits(at, length, end, PAGE_BYTES) && (at + length <= start || at >= start + size)
  }

  function piecesOf({ copy, twin, bytes }: MappingRange): number {
    const end = limit()
    if (bytes <= 0 || bytes % PAGE_BYTES !== 0)
      throw new RangeError("Expected a whole number of mapped pages")
    if (!mapped(copy, bytes, end)) throw new RangeError("Invalid mapping copy")
    if (twin !== absent && (!mapped(twin, bytes, end) || Math.abs(copy - twin) < bytes))
      throw new RangeError("Invalid mapping twin")
    return bytes / layout.piece
  }

  /** On entry and again on return, after the kernel has put this thread back in. */
  function setTurn(current: number): void {
    entered = current
    if (turn) turn.value = current
  }

  /** The last turn that anybody can note while this thread is in. A sibling can be one turn ahead of it. */
  const newest = (): number => (entered + 1) >>> 0

  function note(address: number, bytes: number): void {
    if (!turn || bytes === 0) return
    if (!Number.isInteger(bytes) || bytes < 0 || !fits(address, bytes, limit(), 1))
      throw new RangeError("Kernel write outside the program")
    loops.note(notes, address, bytes, turn.value)
  }

  /** Only the count leaves Wasm. The program can already have changed the list. */
  function hasStores(mapping: Selection): boolean {
    const pieces = piecesOf(mapping)
    const { copy, twin, brought } = mapping
    if (twin === absent) return false
    const last = newest()
    for (let first = 0; first < pieces; first += layout.batch) {
      const offset = first * layout.piece
      const count = Math.min(pieces - first, layout.batch)
      const own = copy + offset
      const other = twin + offset
      if (loops.pick(own, other, notes, room, count, brought, last, UNSEEN, NO_NEWS)) return true
    }
    return false
  }
  return { notes, room, piecesOf, setTurn, newest, note, hasStores }
}
