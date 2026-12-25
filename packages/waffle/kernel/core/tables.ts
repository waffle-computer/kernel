/** The kernel's tables in a Wasm memory, for a core that is a Wasm module. The page and the disk Worker see the same bytes. */
import { G, MOST_PROCS, P, PROC_BASE } from "../core-ts/combined/kernel/layout.ts"
import { begin, type KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import { DentryField, HandleField, InodeField } from "../core-ts/files/src/shared/layout.ts"
import { AREA } from "./area.ts"
import { formatGroups, GroupsHead, type GroupTable, groupTableBytes } from "./memory-groups.ts"

const WORD_BYTES = 4
const PAGE = 65536
const ALIGNED = 64
const upTo = (value: number, unit: number): number => Math.ceil(value / unit) * unit
/** Behind the tables, the areas of the Workers' modules. */
const areasOf = (at: KernelLayout): number => upTo(at.base * WORD_BYTES + at.bytes, ALIGNED)
/** With `groups`, programs can share a memory. Their table is behind everything else. */
export const newTables = (at: KernelLayout, groups?: GroupTable): WebAssembly.Memory => {
  const end = upTo(areasOf(at) + AREA.COUNT * AREA.BYTES, ALIGNED)
  const pages = Math.ceil((end + (groups ? groupTableBytes(groups) : 0)) / PAGE)
  const tables = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
  begin(tables.buffer as unknown as SharedArrayBuffer)
  if (groups) formatGroups(new Int32Array(tables.buffer), end, groups)
  return tables
}
/** The bytes that belong to one Worker's module. */
export const areaOf = (tables: WebAssembly.Memory, at: KernelLayout, worker: number): Uint8Array =>
  new Uint8Array(tables.buffer, areasOf(at) + worker * AREA.BYTES, AREA.BYTES)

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
  const head = new Int32Array(tables.buffer, 0, G.WORDS)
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
    // Without that table it is somewhere in the memory, for a number that nobody should have asked for.
    group_rows: head[GroupsHead.GroupRows]! || areasOf(at),
    group_row_count: head[GroupsHead.GroupRowCount]!,
  }
}
