import type { Exchange, ExchangeImports, ExchangeValues } from "./contract.ts"
import type { Guest } from "../../abi/guest.ts"
import type { ModuleOf } from "../../core/source.ts"
import { threadOf, VECTOR, type Mapping, type MappingRange, type Workspace } from "./thread.ts"

const bit = (yes: boolean): 0 | 1 => (yes ? 1 : 0)
const FILE_NOTE = BigUint64Array.BYTES_PER_ELEMENT
/**
 * For an atomic's own vector, whatever was found with Busy. A sibling that goes in before the atomic raises Brings sees no news.
 * So it doesn't wait, and can store beside the word while the vector is merged.
 */
const HAS_COMPANY = 0

/** Borrowed with Busy held. Only the kernel can increment the part's Brings. */
export interface HeldPart {
  readonly buffer: SharedArrayBuffer
  readonly brings: bigint
  raise(): bigint
}

/** The caller has resolved the opcode and rights. Even a failing compare-exchange can store. */
export interface FileAtomic {
  readonly address: number
  readonly width: 1 | 2 | 4 | 8
  readonly canStore: boolean
  apply(offset: number): bigint
}

function atomicOffset(op: FileAtomic, { copy, twin, bytes }: Mapping, absent: number): number {
  const offset = op.address - copy
  if (offset < 0 || offset + op.width > bytes || offset % op.width !== 0)
    throw new RangeError("Misaligned or out-of-range file atomic")
  if (op.canStore && twin === absent) throw new RangeError("Atomic write without a twin")
  return offset
}

function hasLoops(value: WebAssembly.Exports): value is WebAssembly.Exports & Exchange {
  return (
    typeof value.note === "function" &&
    typeof value.pick === "function" &&
    typeof value.exchange === "function" &&
    typeof value.merge === "function"
  )
}

function bind(
  module: WebAssembly.Module,
  guest: Guest,
  workspace: Workspace,
  values: ExchangeValues,
) {
  const { layout, absent } = values
  let held: HeldPart | undefined
  let length = 0
  let brings = 0n

  function part() {
    if (!held) throw new Error("No part held for exchange")
    return held
  }

  const home: ExchangeImports["home"] = {
    read(fileOffset, to, bytes) {
      const source = new Uint8Array(part().buffer, fileOffset >>> 0, bytes >>> 0)
      guest.bytes.set(source, to >>> 0)
    },
    raise() {
      brings = part().raise()
    },
    mark(piece) {
      new DataView(part().buffer, length).setBigUint64((piece >>> 0) * FILE_NOTE, brings, true)
    },
    write(fileOffset, from, bytes) {
      const data = new Uint8Array(part().buffer, 0, length)
      if (!guest.copyTo(data, fileOffset >>> 0, from >>> 0, bytes >>> 0))
        throw new RangeError("Exchange source outside the program")
    },
  }
  const imports = { env: { memory: guest.memory }, home } satisfies ExchangeImports
  const { exports } = new WebAssembly.Instance(module, imports)
  if (!hasLoops(exports)) throw new WebAssembly.LinkError("Missing exchange functions")
  const loops: Exchange = exports
  const thread = threadOf(guest, workspace, loops, values)
  const { notes, room, piecesOf, setTurn, note, hasStores } = thread

  function publish(piece: number): void {
    home.raise()
    home.mark(piece)
  }

  function atomic(map: Mapping, op: FileAtomic, offset: number): bigint {
    const piece = Math.floor(offset / layout.piece)
    if (op.canStore) publish(piece)
    const value = op.apply(offset)
    if (map.twin === absent) return value
    const from = offset - (offset % VECTOR)
    const stage = room + layout.staged
    home.read(from, stage, VECTOR)
    if (loops.merge(map.copy + from, map.twin + from, stage, VECTOR, HAS_COMPANY)) {
      // A load can still have picked up a store next to it from a sibling.
      if (!op.canStore) publish(piece)
      home.write(from, stage, VECTOR)
    }
    return value
  }

  function check(map: MappingRange, buffer: SharedArrayBuffer): number {
    if (held) throw new Error("Nested exchange on the same thread")
    const pieces = piecesOf(map)
    if (buffer.growable || buffer.byteLength !== map.bytes + pieces * FILE_NOTE)
      throw new RangeError("Wrong part size including file notes")
    return pieces
  }

  /** Prepare a new copy or upgrade. The caller publishes Flags only after this returns. */
  function fill(map: MappingRange, { buffer }: HeldPart): void {
    check(map, buffer)
    const data = new Uint8Array(buffer, 0, map.bytes)
    const destination = guest.bytes
    destination.set(data, map.copy)
    if (map.twin !== absent) destination.set(data, map.twin)
  }

  /** The caller commits Seen on success. Brought and the turn are always the kernel's. */
  function exchange(map: Mapping, file: HeldPart): bigint
  function exchange(map: Mapping, file: HeldPart, op: FileAtomic): { seen: bigint; value: bigint }
  function exchange(map: Mapping, file: HeldPart, op?: FileAtomic) {
    const pieces = check(map, file.buffer)
    const offset = op ? atomicOffset(op, map, absent) : 0
    const { copy, twin, brought, seen, alone } = map
    length = map.bytes
    brings = file.brings
    held = file
    try {
      loops.exchange(
        copy,
        twin,
        notes,
        room,
        pieces,
        brought,
        thread.newest(),
        seen,
        bit(brings !== seen),
        bit(alone),
      )
      if (!op) return brings
      const value = atomic(map, op, offset)
      return { seen: brings, value }
    } finally {
      held = undefined
    }
  }

  return { setTurn, note, hasStores, fill, exchange }
}

/** Load once on first use, before taking Busy. Each thread gets its own private instance. */
export async function loadExchange(moduleOf: ModuleOf, values: ExchangeValues) {
  const module = await moduleOf(values.file)
  return (guest: Guest, workspace: Workspace) => bind(module, guest, workspace, values)
}
