/** The kernel's tables in a Wasm memory, for a core that is a Wasm module. The page and the disk Worker see the same bytes. */
import {
  DISK_OWNER,
  G,
  LANES,
  MOST_PROCS,
  P,
  PAGE_OWNER,
  PROC_BASE,
} from "../core-ts/combined/kernel/layout.ts"
import { begin, type KernelLayout } from "../core-ts/combined/kernel/memory.ts"
import {
  DentryField,
  HandleField,
  INODE_LOSS_WORDS,
  InodeField,
  PAGE as FILE_PAGE,
  PageField,
  stayWord,
} from "../core-ts/files/src/shared/layout.ts"
import { processors } from "../core-ts/late/processors.ts"
import { WINDOW_BYTES } from "../lane/layout.ts"
import { AREA, ROOM } from "./area.ts"
import { formatGroups, GroupsHead, type GroupTable, groupTableBytes } from "./memory-groups.ts"

const WORD_BYTES = 4
const PAGE = 65536
export const pagesIn = ({ buffer }: WebAssembly.Memory): number => buffer.byteLength / PAGE
const ALIGNED = 64
const upTo = (value: number, unit: number): number => Math.ceil(value / unit) * unit
/** Who gets an area behind the tables. Safari takes the whole memory from its page at once, so there is none that nobody needs. */
export interface Areas {
  /** Workers for programs that there can be at the same time. Their numbers are below this. */
  readonly workers: number
  /** The disk Worker has an instance too. */
  readonly hasDisk?: boolean
}
export interface Tables extends Areas {
  readonly tables: WebAssembly.Memory
}
/** The page's area comes first behind the tables, then its room, and then the areas of the Workers for programs. */
const areasOf = (at: KernelLayout): number => upTo(at.base * WORD_BYTES + at.bytes, ALIGNED)
/** Where the page's room begins. */
export const roomOf = (at: KernelLayout): number => areasOf(at) + AREA.BYTES
const workerAreasOf = (at: KernelLayout): number => upTo(roomOf(at) + ROOM.BYTES, ALIGNED)
/** The Worker that answers lanes has the next area. */
const lanesAreaOf = (at: KernelLayout, workers: number): number =>
  workerAreasOf(at) + workers * AREA.BYTES
/** And its room for the calls of all lanes, which is as large as the window of one. */
export const laneRoomOf = (at: KernelLayout, workers: number): number =>
  lanesAreaOf(at, workers) + AREA.BYTES
/** The disk Worker's area is behind all that programs and the page need. */
const diskAreaOf = (at: KernelLayout, workers: number): number =>
  upTo(laneRoomOf(at, workers) + WINDOW_BYTES, ALIGNED)
/** The table of the shared memories comes last, when there is one. */
const groupsOf = (at: KernelLayout, { workers, hasDisk }: Areas): number =>
  diskAreaOf(at, workers) + (hasDisk ? AREA.BYTES : 0)
function areaAt(at: KernelLayout, { workers, hasDisk }: Areas, worker: number): number {
  if (worker === PAGE_OWNER) return areasOf(at)
  if (worker === LANES) return lanesAreaOf(at, workers)
  if (worker === DISK_OWNER && hasDisk) return diskAreaOf(at, workers)
  if (worker < workers) return workerAreasOf(at) + worker * AREA.BYTES
  throw new RangeError(
    `the tables have areas for ${workers} Workers, and none for number ${worker}`,
  )
}
/** The bits that a row's number has at most. A torn number is cut down to them, and may then name a row behind its table. */
const maskOf = (rows: number): number => 2 ** Math.ceil(Math.log2(rows)) - 1
const bytesAt = (at: KernelLayout, words: number): number => (at.base + words) * WORD_BYTES
/** Where the last row ends that a torn number can name. With small tables that is behind all of them. */
function reachOf(at: KernelLayout): number {
  const rows = [
    [at.inode, at.inodes, InodeField.WORDS],
    [at.dentry, at.dentries, DentryField.WORDS],
    [at.handle, at.handles, HandleField.WORDS],
    [at.losses, at.inodes, INODE_LOSS_WORDS],
  ] as const
  const ends = rows.map(([first, count, words]) => bytesAt(at, first + (maskOf(count) + 1) * words))
  const processes = (PROC_BASE + MOST_PROCS * P.WORDS) * WORD_BYTES
  const stays = bytesAt(at, stayWord(at, maskOf(at.inodes)) + 1)
  return Math.max(processes, stays, ...ends)
}
function tablePages(at: KernelLayout, areas: Areas, groups?: GroupTable): number {
  const end = groupsOf(at, areas)
  return Math.ceil(Math.max(end + (groups ? groupTableBytes(groups) : 0), reachOf(at)) / PAGE)
}
/** How much `newTables` takes. */
export const tableBytes = (at: KernelLayout, areas: Areas): number => tablePages(at, areas) * PAGE
/**
 * What the lanes need is behind the areas of the Workers. Any page can get a program behind a lane later, and by then all Workers have
 * this memory. So it is there from the start: Safari takes all that a shared memory may grow to at once, so a later one would save
 * nothing. With `groups`, programs can share a memory, and their table is last.
 */
export function newTables(at: KernelLayout, areas: Areas, groups?: GroupTable): Tables {
  const pages = tablePages(at, areas, groups)
  const tables = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
  begin(tables.buffer as unknown as SharedArrayBuffer)
  if (groups) formatGroups(new Int32Array(tables.buffer), groupsOf(at, areas), groups)
  return { tables, ...areas }
}
/** The bytes that belong to the module of one Worker or of the page. */
export const areaOf = (tables: Tables, at: KernelLayout, worker: number): Uint8Array =>
  new Uint8Array(tables.tables.buffer, areaAt(at, tables, worker), AREA.BYTES)

/**
 * The pages that one Worker's module has taken for a long write. The bytes of the program go there while nobody has the lock, and
 * the module says where they begin.
 */
export class HeldPages {
  /** The first words of the Worker's area. */
  private readonly area: Int32Array
  private readonly rows: Int32Array
  private readonly pages: Uint8Array
  constructor(area: Uint8Array, at: KernelLayout) {
    this.area = new Int32Array(area.buffer, area.byteOffset, AREA.LOOK_AT / WORD_BYTES)
    this.rows = new Int32Array(
      area.buffer,
      (at.base + at.pageTable) * WORD_BYTES,
      at.pages * PageField.WORDS,
    )
    this.pages = new Uint8Array(area.buffer, (at.base + at.page) * WORD_BYTES, at.pages * FILE_PAGE)
  }
  private word(place: number): number {
    return this.area[place / WORD_BYTES]!
  }
  private after(page: number): number {
    return this.rows[page * PageField.WORDS + PageField.AGAIN]!
  }
  /** Puts some more bytes behind those that are there. Pages that lie in a row are filled with one copy. */
  add(bytes: Uint8Array): void {
    let page = this.word(AREA.COPY_TO)
    let offset = (this.word(AREA.HELD_FROM) + this.word(AREA.COPIED)) % FILE_PAGE
    let done = 0
    while (done < bytes.length) {
      const left = bytes.length - done
      const start = page * FILE_PAGE + offset
      let room = FILE_PAGE - offset
      let next = this.after(page)
      for (; room < left && next === page + 1; next = this.after(page)) {
        page = next
        room += FILE_PAGE
      }
      const count = Math.min(room, left)
      this.pages.set(count === bytes.length ? bytes : bytes.subarray(done, done + count), start)
      done += count
      offset = (offset + count) % FILE_PAGE
      if (offset === 0) page = next
    }
    this.area[AREA.COPIED / WORD_BYTES] = this.word(AREA.COPIED) + done
    this.area[AREA.COPY_TO / WORD_BYTES] = page
  }
}

/** What the module is told with its instance in `worker`, see `crates/kernel/ground/src/at.rs`. */
export function addressesOf(
  areas: Tables,
  at: KernelLayout,
  worker: number,
): Record<string, number> {
  const { tables } = areas
  const bytes = (words: number): number => bytesAt(at, words)
  if (reachOf(at) > tables.buffer.byteLength)
    throw new RangeError("a torn number of a row could lead out of the tables")
  const head = new Int32Array(tables.buffer, 0, G.WORDS)
  return {
    head: bytes(0),
    undo: bytes(at.undo),
    buckets: bytes(at.buckets),
    inodes: bytes(at.inode),
    dentries: bytes(at.dentry),
    handles: bytes(at.handle),
    losses: bytes(at.losses),
    stays: bytes(at.stays),
    areas: areasOf(at),
    area: areaAt(at, areas, worker),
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
    processors: processors(),
    // Without that table it is somewhere in the memory, for a number that nobody should have asked for.
    group_rows: head[GroupsHead.GroupRows]! || areasOf(at),
    group_row_count: head[GroupsHead.GroupRowCount]!,
  }
}
