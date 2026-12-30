import {
  Access,
  F,
  FILE_ACCESS,
  FILE_BASE,
  FILE_PATH_ONLY,
  FileKind,
  P,
  ProcState,
} from "../../../kernel/tables/layout.ts"
import { FileType, OpenFlag } from "../../../kernel/tables/files.ts"
import { Flock, KernelRows, MAX_FILES, HandleField as H } from "../core.ts"
import {
  BUCKET_NAMES,
  DentryField as D,
  DIRECT_PAGES,
  Head,
  InodeField as N,
  LoadField,
  LoadState,
  LONGEST_NAME,
  LONGEST_PATH as STORE_PATH_LIMIT,
  MapPage,
  NAME_LENGTH,
  PAGE,
  PAGE_WORDS,
  PageField as Q,
} from "../../../kernel/tables/store.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import { type KernelTables, processRow } from "./processes.ts"
import type { Tables } from "./tables.ts"
import { LAST_OWNER, Rule, type Say, within } from "./rule.ts"
import { nameReader } from "./names.ts"

/** What the page map of an inode can hold. */
const LARGEST_FILE = (DIRECT_PAGES + PAGE_WORDS + PAGE_WORDS * PAGE_WORDS) * PAGE
const FILE_TYPES: ReadonlySet<number> = new Set([
  FileType.DIR,
  FileType.FILE,
  FileType.LINK,
  FileType.CHAR,
  FileType.FIFO,
])

/** Between the two tables. */
function togetherRules(kernel: KernelTables, { w, at }: Tables, quiet: boolean, say: Say): void {
  const f = new Float64Array(w.buffer, w.byteOffset)
  const fileWord = (file: number, field: F): number =>
    kernel.words[FILE_BASE + file * F.WORDS + field]!
  const proc = (slot: number, field: P): number =>
    Atomics.load(kernel.words, processRow(slot) + field)
  const typeOf = (ino: number): number => w[at.inode + ino * N.WORDS + N.MODE]! >>> TYPE_SHIFT
  for (let row = 0; row < MAX_FILES; row++) {
    const kind: FileKind = fileWord(row, F.Kind)
    if (!KernelRows.isStored(kind)) continue
    const handle = fileWord(row, F.Target)
    const h = at.handle + handle * H.WORDS
    if (!within(handle - 1, at.handles - 1) || w[h + H.INODE] === 0 || w[h + H.OWNER] !== row + 1) {
      say(Rule.X1, `file row ${row} has handle ${handle}, which is not its own`)
      continue
    }
    const ino = w[h + H.INODE]!
    if (
      (kind === FileKind.Directory) !== (typeOf(ino) === FileType.DIR) ||
      (kind === FileKind.Device) !== (typeOf(ino) === FileType.CHAR)
    )
      say(
        Rule.X2,
        `file row ${row} is ${FileKind[kind]} and inode ${ino} is of type ${typeOf(ino)}`,
      )
    const flags = fileWord(row, F.Flags)
    const mayWrite = ((flags >> FILE_ACCESS) & Access.Write) !== 0 && (flags & FILE_PATH_ONLY) === 0
    if (mayWrite && (w[h + H.FLAGS]! & OpenFlag.WRITE) === 0)
      say(Rule.X3, `file row ${row} may write, its handle ${handle} may not`)
    const position = f[(h + H.POSITION) >> 1]!
    if (!Number.isSafeInteger(position) || position < 0)
      say(Rule.X4, `handle ${handle} is at ${position}`)
  }
  for (let slot = 0; slot < kernel.at.processes; slot++) {
    const cwd = proc(slot, P.Cwd) - 1
    if (proc(slot, P.State) === ProcState.Free || cwd < 0) continue
    if (fileWord(cwd, F.Kind) !== FileKind.Directory)
      say(
        Rule.X5,
        `process row ${slot} works in file row ${cwd}, which is ${FileKind[fileWord(cwd, F.Kind)]}`,
      )
  }
  for (let handle = 1; handle < w[Head.HANDLE_HIGH]!; handle++) {
    const h = at.handle + handle * H.WORDS
    const worker = w[h + H.OWNER]! - 1 - MAX_FILES
    if (w[h + H.INODE] === 0 || worker < 0) continue
    if (quiet || worker >= LAST_OWNER)
      say(Rule.X6, `handle ${handle} is left over from Worker ${worker}`)
  }
}

function nameRules(files: Tables, say: Say): void {
  const { w, at } = files
  const nameOf = nameReader(files)
  const inspect = (bucket: number): void => {
    let steps = 0
    for (
      let d = w[at.buckets + bucket]!;
      d > 0 && d < at.dentries && steps++ < at.dentries;
      d = w[at.dentry + d * D.WORDS + D.BUCKET_NEXT]!
    ) {
      const e = at.dentry + d * D.WORDS
      const length = w[e + D.LENGTH]! & NAME_LENGTH
      if (length < 1 || length > LONGEST_NAME) {
        say(Rule.S1, `name ${d} has ${length} bytes`)
        continue
      }
      const name = nameOf(e)
      if (name === "." || name === ".." || name.includes("/") || name.includes("\0"))
        say(Rule.S1, `name ${d} is ${JSON.stringify(name)}`)
      const parent = w[e + D.PARENT]!
      const directory = at.inode + parent * N.WORDS
      if (
        !within(parent - 1, at.inodes - 1) ||
        w[directory + N.MODE]! >>> TYPE_SHIFT !== FileType.DIR ||
        w[directory + N.NLINK] === 0
      )
        say(
          Rule.S2,
          `name ${d} ${JSON.stringify(name)} is in ${parent}, which is no directory that exists`,
        )
    }
    if (steps > BUCKET_NAMES) say(Rule.S10, `bucket ${bucket} has ${steps} names`)
  }
  for (let bucket = 0; bucket <= at.bucketMask; bucket++) inspect(bucket)
}

function inodeRules({ w, at }: Tables, say: Say): void {
  const f = new Float64Array(w.buffer, w.byteOffset)
  const locks = new Map<number, number>()
  for (let handle = 1; handle < w[Head.HANDLE_HIGH]!; handle++) {
    const h = at.handle + handle * H.WORDS
    const ino = w[h + H.INODE]!
    if (ino === 0) continue
    if (!within(ino - 1, at.inodes - 1) || w[at.inode + ino * N.WORDS + N.MODE] === 0)
      say(Rule.S3, `handle ${handle} is of inode ${ino}, which is free`)
    if (w[h + H.FLOCK] === Flock.SHARED) locks.set(ino, (locks.get(ino) ?? 0) + 1)
    if (w[h + H.FLOCK] === Flock.EXCLUSIVE) locks.set(ino, (locks.get(ino) ?? 0) - 1)
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * N.WORDS
    const mode = w[r + N.MODE]!
    if (mode === 0) continue
    const type = mode >>> TYPE_SHIFT
    const size = f[(r + N.SIZE) >> 1]!
    if (!FILE_TYPES.has(type)) say(Rule.S4, `inode ${ino} is of type ${type}`)
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > (type === FileType.LINK ? STORE_PATH_LIMIT : LARGEST_FILE)
    )
      say(Rule.S5, `inode ${ino} has ${size} bytes`)
    if (w[r + N.FLOCK] !== (locks.get(ino) ?? 0))
      say(
        Rule.S6,
        `inode ${ino} has lock word ${w[r + N.FLOCK]}, its handles make ${locks.get(ino) ?? 0}`,
      )
    // What a link says stands in slots for names, which `check` counts.
    if (type === FileType.FILE) mapRules(w, at, ino, say)
  }
}
/** Every page that a file names is noted as this file's, at this place. A page only on disk stands there as minus its block. */
function mapRules(w: Int32Array, at: Tables["at"], ino: number, say: Say): void {
  const r = at.inode + ino * N.WORDS
  const own = (page: number, index: number): boolean => {
    if (page <= 0) return false
    const q = at.pageTable + page * Q.WORDS
    if (page < at.pages && w[q + Q.INODE] === ino && w[q + Q.INDEX] === index) return true
    say(
      Rule.S7,
      `inode ${ino} has page ${page} at ${index}, noted for ${page < at.pages ? `${w[q + Q.INODE]} at ${w[q + Q.INDEX]}` : "nobody"}`,
    )
    return false
  }
  const map = (page: number, which: number, first: number): void => {
    if (!own(page, which)) return
    for (let i = 0; i < PAGE_WORDS; i++) own(w[at.page + page * PAGE_WORDS + i]!, first + i)
  }
  for (let i = 0; i < DIRECT_PAGES; i++) own(w[r + N.DIRECT + i]!, i)
  map(w[r + N.INDIRECT]!, MapPage.FIRST, DIRECT_PAGES)
  const double = w[r + N.DOUBLE]!
  if (!own(double, MapPage.MAPS)) return
  for (let i = 0; i < PAGE_WORDS; i++)
    map(
      w[at.page + double * PAGE_WORDS + i]!,
      MapPage.OTHERS - i,
      DIRECT_PAGES + (i + 1) * PAGE_WORDS,
    )
}

function requestRules({ at, w }: Tables, say: Say): void {
  if (w[Head.SYNC_WANT]! - w[Head.SYNC_DONE]! < 0)
    say(Rule.S8, `${w[Head.SYNC_DONE]} syncs are done, ${w[Head.SYNC_WANT]} were wanted`)
  for (let load: number = Head.LOADS; load < at.undo; load += LoadField.WORDS) {
    if (!within(w[load + LoadField.STATE]!, LoadState.DONE + 1))
      say(
        Rule.S8,
        `request ${(load - Head.LOADS) / LoadField.WORDS} is in state ${w[load + LoadField.STATE]}`,
      )
  }
}

export function fileIsolation(kernel: KernelTables, files: Tables, quiet: boolean, say: Say): void {
  togetherRules(kernel, files, quiet, say)
  nameRules(files, say)
  inodeRules(files, say)
  requestRules(files, say)
}
