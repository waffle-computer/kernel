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

/** The room is an address, and only this thread uses it. Without `program` nobody notes what is stored. */
export interface Workspace {
  readonly room: number
  readonly program?: NotedProgram
}
interface Area {
  readonly from: number
  readonly end: number
}
const isApart = (one: Area, other: Area): boolean => one.end <= other.from || one.from >= other.end

/** Where no mapping may lie: the room, and all that is reserved for notes and rooms. */
function areasOf({ room, program }: Workspace, { layout }: ExchangeValues): readonly Area[] {
  const own = { from: room, end: room + layout.room }
  if (!program) return [own]
  const notes = program.store_notes.value >>> 0
  const from = notes - layout.header
  if (from <= 0) throw new RangeError("Missing store note header")
  const rooms = notes + layout.bytes
  const reserved = { from, end: rooms + layout.rooms * layout.room }
  if (isApart(own, reserved)) return [reserved, own]
  if (own.from < rooms || own.end > reserved.end)
    throw new RangeError("Exchange room over the store notes")
  return [reserved]
}

function fits(at: number, bytes: number, limit: number, alignment: number): boolean {
  return Number.isInteger(at) && at >= 0 && at % alignment === 0 && at + bytes <= limit
}

export function threadOf(guest: Guest, space: Workspace, loops: Exchange, values: ExchangeValues) {
  const { memory } = guest
  const { layout, absent } = values
  const { room, program } = space
  const areas = areasOf(space, values)
  const notes = program ? program.store_notes.value >>> 0 : absent
  const turn = program?.note_turn
  // Kept here, because the program can write its own word.
  let entered = 0
  const { length } = guest.bytes
  const isWhole = areas.every(({ from, end }) => fits(from, end - from, length, VECTOR))
  if (!isWhole || !fits(room, layout.room, length, VECTOR))
    throw new RangeError("Invalid exchange workspace")
  const last = Math.max(...areas.map(({ end }) => end))

  function limit(): number {
    const end = guest.bytes.length
    if (guest.memory !== memory || end < last)
      throw new RangeError("Exchange workspace left the program")
    return end
  }

  function mapped(at: number, length: number, end: number): boolean {
    const range = { from: at, end: at + length }
    return fits(at, length, end, PAGE_BYTES) && areas.every((area) => isApart(range, area))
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
    const until = newest()
    for (let first = 0; first < pieces; first += layout.batch) {
      const offset = first * layout.piece
      const count = Math.min(pieces - first, layout.batch)
      const own = copy + offset
      const other = twin + offset
      if (loops.pick(own, other, notes, room, count, brought, until, UNSEEN, NO_NEWS)) return true
    }
    return false
  }
  return { notes, room, piecesOf, setTurn, newest, note, hasStores }
}
