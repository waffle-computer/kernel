/** The kernel's tables in a Wasm memory, for a core that is a Wasm module. The page and the disk Worker see the same bytes. */
import { MOST_PROCS, P, PROC_BASE } from "../core-ts/combined/kernel/layout.ts"
import { begin, type KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import { DentryField, HandleField, InodeField } from "../core-ts/files/src/shared/layout.ts"
import { WINDOW_BYTES } from "../lane/layout.ts"
import { AREA, ROOM } from "./area.ts"

const WORD_BYTES = 4
const PAGE = 65536
const ALIGNED = 64
const upTo = (value: number, unit: number): number => Math.ceil(value / unit) * unit
/** Behind the tables, the areas of the modules and the page's room. */
const areasOf = (at: KernelLayout): number => upTo(at.base * WORD_BYTES + at.bytes, ALIGNED)
/** With lanes, their room comes last. */
export const newTables = (at: KernelLayout, hasLanes = false): WebAssembly.Memory => {
  const end = hasLanes ? laneRoomOf(at) + WINDOW_BYTES : roomOf(at) + ROOM.BYTES
  const pages = Math.ceil(end / PAGE)
  const tables = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
  begin(tables.buffer as unknown as SharedArrayBuffer)
  return tables
}
/** The bytes that belong to the module of one Worker or of the page. */
export const areaOf = (tables: WebAssembly.Memory, at: KernelLayout, worker: number): Uint8Array =>
  new Uint8Array(tables.buffer, areasOf(at) + worker * AREA.BYTES, AREA.BYTES)
/** Where the page's room begins. */
export const roomOf = (at: KernelLayout): number => areasOf(at) + ROOM.FROM
/** And that for the calls of all lanes, which is as large as the window of one. Only the Worker that answers lanes uses it. */
export const laneRoomOf = (at: KernelLayout): number => upTo(roomOf(at) + ROOM.BYTES, ALIGNED)

/** The bits that a row's number has at most. A torn number is cut down to them, and may then name a row behind its table. */
const maskOf = (rows: number): number => 2 ** Math.ceil(Math.log2(rows)) - 1
/** What the module is told with its instance, see `crates/kernel/ground/src/at.rs`. */
export function addressesOf(tables: WebAssembly.Memory, at: KernelLayout): Record<string, number> {
  const bytes = (words: number): number => (at.base + words) * WORD_BYTES
  const rows = [
    [at.inode, at.inodes, InodeField.WORDS],
    [at.dentry, at.dentries, DentryField.WORDS],
    [at.handle, at.handles, HandleField.WORDS],
  ] as const
  const ends = rows.map(([first, count, words]) => bytes(first + (maskOf(count) + 1) * words))
  const processes = (PROC_BASE + MOST_PROCS * P.WORDS) * WORD_BYTES
  if (Math.max(processes, ...ends) > tables.buffer.byteLength)
    throw new RangeError("a torn number of a row could lead out of the tables")
  return {
    head: bytes(0),
    undo: bytes(at.undo),
    buckets: bytes(at.buckets),
    inodes: bytes(at.inode),
    dentries: bytes(at.dentry),
    handles: bytes(at.handle),
    areas: areasOf(at),
    bucket_mask: at.bucketMask,
    inode_mask: maskOf(at.inodes),
    dentry_mask: maskOf(at.dentries),
    handle_mask: maskOf(at.handles),
    inode_count: at.inodes,
    dentry_count: at.dentries,
    handle_count: at.handles,
    page_count: at.pages,
    processes: at.processes,
    pipes: at.pipes,
    blocks: at.blocks,
    mask_words: at.maskWords,
    rings: at.ringBytes,
    block_bytes: at.blockBytes,
    page_table: bytes(at.pageTable),
    page_area: bytes(at.page),
  }
}
