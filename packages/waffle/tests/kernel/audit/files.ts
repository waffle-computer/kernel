import {
  Access,
  F,
  FILE_ACCESS,
  FILE_BASE,
  FileKind,
  PAGE_OWNER,
} from "../../../kernel/tables/layout.ts"
import { HandleField as H, KernelRows, MAX_FILES, ModuleRows, SOCKET_BASE } from "../core.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { MAX_SOCKETS, Socket } from "../../../kernel/tables/rows.ts"
import { SocketState, SocketType } from "../../../kernel/tables/sockets.ts"
import type { KernelTables } from "./processes.ts"
import type { Tables } from "./tables.ts"

/** The owner is complemented while a folder close still needs to reach the host. */
export function handleOf(words: Int32Array, file: number): number {
  const row = FILE_BASE + file * F.WORDS
  const kind = words[row + F.Kind]!
  if (kind === Kind.FIFO) return words[row + F.Aux]!
  if (kind === Kind.FOLDER && words[row + F.Own]! < 0) return 0
  if (kind === Kind.FOLDER || KernelRows.isStored(kind)) return words[row + F.Target]!
  return 0
}

/** Check both directions between open handles and file rows. A Worker can keep handles during startup. */
export function auditFiles(
  { words }: KernelTables,
  { w, at }: Tables,
  own: readonly number[] = [],
): string[] {
  const wrong: string[] = []
  const handleOfRow = new Map<number, number>()
  for (let handle = 1; handle < w[Head.HANDLE_HIGH]!; handle++) {
    const h = at.handle + handle * H.WORDS
    const ino = w[h + H.INODE]!
    if (ino === 0 || own.includes(handle)) continue
    const row = w[h + H.OWNER]! - 1
    if (handleOfRow.has(row))
      wrong.push(`row ${row} has handles ${handleOfRow.get(row)} and ${handle}`)
    handleOfRow.set(row, handle)
    if (row < MAX_FILES && handleOf(words, row) !== 0) continue
    const kind = row < MAX_FILES ? words[FILE_BASE + row * F.WORDS + F.Kind]! : FileKind.Free
    wrong.push(`handle ${handle} of file ${ino} names row ${row}, which is ${FileKind[kind]}`)
  }
  for (let row = 0; row < MAX_FILES; row++) {
    const noted = handleOf(words, row)
    if (noted !== 0 && handleOfRow.get(row) !== noted)
      wrong.push(`row ${row} notes handle ${noted}, but ${handleOfRow.get(row)} names it`)
  }
  return wrong
}

export interface PipeEnds {
  readonly readers: Int32Array
  readonly writers: Int32Array
}

function countSockets(words: Int32Array, { readers, writers }: PipeEnds): void {
  for (let socket = 0; socket < MAX_SOCKETS; socket++) {
    const row = SOCKET_BASE + socket * Socket.WORDS
    const state = words[row + Socket.State]!
    // One that is closed and still a peer has let go of its pipes, whose names stay in its row.
    if (state === SocketState.FREE || state === SocketState.GONE) continue
    const from = words[row + Socket.In]!
    const to = words[row + Socket.Out]!
    if (from) readers[from - 1]!++
    // A datagram socket owns both ends of its input pipe.
    if (from && words[row + Socket.Type] === SocketType.DGRAM) writers[from - 1]!++
    if (to) writers[to - 1]!++
  }
}

/** Count pipe ends even when this observer has no socket or FIFO implementation installed. */
export function auditOpenFiles(
  { words, at }: KernelTables,
  refs: Int32Array,
  wrong: string[],
  afterKind?: (file: number) => void,
): PipeEnds {
  const ends = { readers: new Int32Array(at.pipes), writers: new Int32Array(at.pipes) }
  for (let file = 0; file < MAX_FILES; file++) {
    const row = FILE_BASE + file * F.WORDS
    // A Worker can free a closed folder row outside the lock. Read its kind only once.
    const kind = words[row + F.Kind]!
    afterKind?.(file)
    const expected = kind === FileKind.Free ? 0 : words[row + F.Refs]!
    const owner = kind === Kind.FOLDER ? words[row + F.Own]! : 0
    if (owner < 0) {
      if (~owner > PAGE_OWNER) wrong.push(`file ${file}: closed, and nobody tells the host`)
    } else if (kind !== FileKind.Free && expected === 0)
      wrong.push(`file ${file}: open, and nobody has it`)
    if (refs[file] !== expected)
      wrong.push(`file ${file}: ${expected} refs noted, ${refs[file]} held`)
    if (kind === FileKind.Free) continue
    const target = words[row + F.Target]!
    if (kind === FileKind.PipeRead) ends.readers[target]!++
    if (kind === FileKind.PipeWrite) ends.writers[target]!++
    if (kind !== Kind.FIFO) continue
    const access = words[row + F.Flags]! >> FILE_ACCESS
    const pipe =
      words[ModuleRows.FIFO_BASE + target * ModuleRows.Fifo.WORDS + ModuleRows.Fifo.Pipe]!
    if (access & Access.Read) ends.readers[pipe]!++
    if (access & Access.Write) ends.writers[pipe]!++
  }
  countSockets(words, ends)
  return ends
}
