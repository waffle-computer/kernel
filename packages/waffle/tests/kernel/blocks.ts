/**
 * TypeScript says by its length how many blocks a file has, also for its holes, and so it does for a link. Rust counts the pages that are
 * there. Nobody repairs that in TypeScript, so where both are compared, its record gets what its own tables say.
 */
import { COMPUTED, fileAt, InodeField, PAGE } from "../../kernel/tables/store.ts"
import { FileSystem } from "../../kernel/abi/file-calls.ts"
import { TYPE_SHIFT } from "../../store/log/records.ts"
import { FileType } from "../../kernel/tables/files.ts"
import { pageAt } from "./audit/map.ts"
import type { Tables as StoreTables } from "./audit/tables.ts"

const STATS: ReadonlySet<string> = new Set(["path_filestat_ext", "fd_filestat_ext"])
/** Where the record of a file has its volume, its number, its type, its length and its blocks. */
const [VOLUME, NUMBER, TYPE, LENGTH, BLOCKS] = [0, 8, 16, 32, 80] as const
const BLOCK_BYTES = 512
type Tables = Pick<StoreTables, "w" | "at">

/** The row of the file that the record is about. */
function rowOf({ w, at }: Tables, volume: number, number: number): number {
  for (let ino = 1; ino < at.inodes; ino++) {
    const row = at.inode + ino * InodeField.WORDS
    if (fileAt(w, at, ino) !== number || w[row + InodeField.VOLUME] !== volume) continue
    if (w[row + InodeField.MODE]! >>> TYPE_SHIFT === FileType.FILE) return row
  }
  throw new Error(`no file of volume ${volume} has the number ${number}`)
}
function pagesOf(tables: Tables, volume: number, number: number, length: number): number {
  const row = rowOf(tables, volume, number)
  const pages = Math.ceil(length / PAGE)
  if (tables.w[row + InodeField.AUX] !== 0) return pages
  let count = 0
  for (let page = 0; page < pages; page++) if (pageAt(tables, row, page) !== 0) count++
  return count
}
function countBlocks(tables: Tables, record: DataView): void {
  const volume = record.getUint32(VOLUME, true) - FileSystem.FILES
  const number = record.getUint32(NUMBER, true)
  // A name in /proc has no inode and takes no room.
  const isStored = volume >= 0 && number < COMPUTED
  const isFile = isStored && record.getUint32(TYPE, true) === FileType.FILE
  const length = Number(record.getBigUint64(LENGTH, true))
  const pages = isFile ? pagesOf(tables, volume, number, length) : 0
  record.setBigUint64(BLOCKS, BigInt((pages * PAGE) / BLOCK_BYTES), true)
}
/** After each call of a program in TypeScript, with its arguments and its result. Only a `stat` that found something is changed. */
export function correctBlocks(
  tables: Tables,
  { buffer }: WebAssembly.Memory,
  name: string,
  args: readonly (number | bigint)[],
  result: unknown,
): void {
  if (!STATS.has(name) || result !== 0) return
  // Behind the record comes only how much room there is for it.
  countBlocks(tables, new DataView(buffer, Number(args.at(-2))))
}
