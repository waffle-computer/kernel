import { FileState, Head, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import { isDirty } from "../../../../kernel/tables/disk.ts"
import { ROOT_INO, Errno } from "../../../../kernel/tables/files.ts"
import type { SharedStore } from "../../../kernel/core.ts"
import { fileState, isLetGo, letGo, takeBack } from "../../../../store/disk/disk-hold.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../../store/disk/space.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { isLog, Recorder, type Write } from "../../../store/recorder.ts"
import { FixedCheck } from "./checks.ts"
import { live, synced } from "./day.ts"
import { lastStep, tabOn } from "./recorded.ts"
import { fails } from "./referee.ts"
import { RefusingFile } from "./refusing-file.ts"
import { cutPower, Told } from "./told.ts"

/** Histories on a volume that has little room left, or none, and on a disk that takes nothing. */

const SIZES: StoreSizes = { inodes: 256, dentries: 512, handles: 8, pages: 256 }
/** Files that a volume is filled with. Each has its number, from 1 on, in every byte. */
const old = (value: number): string => `/old${value}`

/** What a history begins with. All of it is on the disk for good. */
interface Start {
  readonly file: MemoryFile
  readonly told: Told
}
/** The same volume, to go on from and to see which writes come from now on. */
function goOnFrom({ file, told }: Start): { readonly file: Recorder; readonly told: Told } {
  const next = new Recorder(file)
  next.limit = file.limit
  return { file: next, told: told.settled() }
}
function save(store: SharedStore, file: Recorder, told: Told): void {
  const errno = store.sync()
  if (errno !== 0) fails(FixedCheck.ROOM, "a program cannot save", `${errno}`)
  told.saved(lastStep(file))
}

/** Write files until nothing more is taken, and answer how many there are. */
function fill(file: Recorder, told: Told, mib: number, pages: number): number {
  file.limit = mib * SEGMENT
  const { store } = tabOn(file, SIZES)
  let made = 0
  while (told.put(store, old(made + 1), made + 1, pages)) made++
  told.remove(store, old(made + 1))
  save(store, file, told)
  return made
}

// ---- A change while the sync of another program leads away from a gap ----

/** Small, because every mount reads all of it, and there are many. */
const [GAP_MIB, GAP_PAGES] = [6, 16] as const
/** The log of the third deletion is missing, so a mount shows the volume as it was after two of them. */
const DELETED = 4
const MISSING = 3
/** Another program deletes this one meanwhile. */
const MEANWHILE = 8

function fullWithGap(): Start {
  const file = new Recorder()
  const told = new Told()
  fill(file, told, GAP_MIB, GAP_PAGES)
  const { store } = tabOn(file, SIZES)
  let missing: readonly Write[] = []
  let shown = told
  for (let i = 1; i <= DELETED; i++) {
    const before = file.steps.flat().length
    if (i === MISSING) shown = told.settled()
    told.remove(store, old(i))
    save(store, file, told)
    if (i === MISSING) missing = file.steps.flat().slice(before).filter(isLog)
  }
  const left = file.after((_, write) => !missing.includes(write))
  left.limit = file.limit
  const mount = tabOn(left, SIZES)
  if (!mount.disk.volume.hasGap || mount.store.w[Head.FULL] !== Errno.NOSPC)
    throw new Error("no gap, or not full")
  return { file: left, told: shown }
}
/**
 * The sync of one program flushes some times before the log goes on behind the gap. Another program deletes a file during one
 * of these flushes, whichever it is, and its own sync is answered. After that the file is gone.
 */
export function changeDuringSync(): void {
  const start = fullWithGap()
  let moment = 1
  while (isDeletedAt(moment, start)) moment++
  if (moment === 1) throw new Error("a sync after a gap does not flush")
}
/** False when the first sync flushes less often than that. */
function isDeletedAt(moment: number, start: Start): boolean {
  const { file, told } = goOnFrom(start)
  const { store } = tabOn(file, SIZES)
  let flushes = 0
  file.flush = () => {
    Recorder.prototype.flush.call(file)
    if (++flushes === moment) told.remove(store, old(MEANWHILE))
  }
  const errno = store.sync()
  if (errno !== 0) fails(FixedCheck.ROOM, "a full volume does not go on behind a gap", `${errno}`)
  const isDeleted = flushes >= moment
  save(store, file, told)
  // Up to that flush, each round has the same cuts. The last one, without a deletion, has them all.
  cutPower(file, SIZES, told, { from: isDeleted ? moment : 0 })
  return isDeleted
}

// ---- A last save that leaves less room than programs could fill ----

/** The contents of four segments fit into memory, so one save can take much more than what is always kept free. */
const WIDE: StoreSizes = { ...SIZES, pages: 1024 }
const LAST_MIB = 16
const SMALL_PAGES = 40
const small = (i: number): string => `/small${i}`
/** Nearly all that is free. */
const LARGE_PAGES = 800
/** These are deleted once the file is back. They don't make enough room for a second large file. */
const AFTERWARDS = 4

/** Just what fits into memory still finds room in it, and it may not grow. */
function nearlyFull(): Start {
  const file = new Recorder()
  const told = new Told()
  file.limit = LAST_MIB * SEGMENT
  const { store, disk } = tabOn(file, WIDE)
  for (let i = 0; file.getSize() < file.limit || disk.space.free > WIDE.pages + SMALL_PAGES; i++) {
    if (!told.put(store, small(i), 1, SMALL_PAGES)) throw new Error("full too early")
    save(store, file, told)
  }
  return { file, told }
}
/** Another program goes on during the last flush, or while the file is closed. */
const Then = { LAST_FLUSH: "during the last flush", CLOSED: "while the file is closed" } as const
type Then = (typeof Then)[keyof typeof Then]

/**
 * A page that is hidden saves a last time, and its file is closed. The file does not grow in that save. Whatever programs
 * write then, once the file is back files can be deleted, and all of that is saved.
 */
export async function lastSaveWithoutRoom(): Promise<void> {
  const start = nearlyFull()
  for (const then of Object.values(Then)) await deletedAfterLastSave(start, then)
}
async function deletedAfterLastSave(start: Start, then: Then): Promise<void> {
  const { file: medium, told } = goOnFrom(start)
  const file = new RefusingFile(medium)
  await live(file, WIDE, function* ({ store }) {
    const { w } = store
    const waitFor = function* (state: FileState): Generator<number, void> {
      while (fileState(w) !== state) yield 1
    }
    // The names are in memory after that, and no contents, so there is room for new ones.
    if (store.unlink(ROOT_INO, "/nothing") !== -Errno.NOENT) throw new Error("no names")
    letGo(w)
    // Before the disk Worker hears of that.
    if (!told.put(store, "/large", 1, LARGE_PAGES)) throw new Error("no room in memory")
    told.remove(store, small(AFTERWARDS))
    const hidden = told.picture
    if (then === Then.LAST_FLUSH)
      file.flushed = () => {
        // The flushes before that one come while everything that has changed still waits.
        if (!isLetGo(w) || isDirty(w)) return
        told.put(store, "/large", 2, LARGE_PAGES)
      }
    yield* waitFor(FileState.CLOSED)
    told.saved(lastStep(medium), hidden)
    cutPower(medium, WIDE, told)
    if (then === Then.CLOSED) for (let i = 0; told.put(store, `/more${i}`, 3, SMALL_PAGES); i++);
    takeBack(w)
    yield* waitFor(FileState.OPEN)
    for (let i = 0; i < AFTERWARDS; i++) told.remove(store, small(i))
    const errno = yield* synced(store)
    if (errno !== 0)
      fails(FixedCheck.ROOM, "a deletion cannot be saved", `${errno}, written ${then}`)
    told.saved(lastStep(medium))
  })
  cutPower(medium, WIDE, told)
}

// ---- A deletion that gives a full disk room ----

const SAVES = 9
/** By then the disk is asked only every half a minute. */
const FULL_FOR_S = 100
const SECOND_MS = 1000
/** Programs have to be quiet for 40 ms before anything is saved without a sync. */
const SOON_MS = 60

/** The disk takes nothing for a long time, then a file is deleted, and there is room. No program asks for a sync. */
export async function roomAfterDeletion(): Promise<void> {
  const medium = new Recorder()
  const told = new Told()
  const first = tabOn(medium, SIZES)
  told.put(first.store, "/old", 1, 1)
  for (let i = 1; i <= SAVES; i++) {
    told.put(first.store, "/new", 1 + i, 1)
    save(first.store, medium, told)
  }
  const file = new RefusingFile(medium)
  await live(file, SIZES, function* ({ store }) {
    file.isRefusing = true
    if (!told.put(store, "/new", 30, 1)) throw new Error("no room in memory")
    for (let i = 0; i < FULL_FOR_S; i++) yield SECOND_MS
    told.remove(store, "/old")
    file.isRefusing = false
    yield SOON_MS
    const missing = told.missingIn(tabOn(new MemoryFile(medium), SIZES).store)
    if (missing !== "") fails(FixedCheck.SOON, "what a full disk did not take still waits", missing)
    told.saved(lastStep(medium))
  })
  cutPower(medium, SIZES, told, { from: 0 })
}

// ---- Flushes that the disk Worker makes while nobody waits ----

const [IDLE_MIB, IDLE_PAGES] = [12, 64] as const
/** The first files stay as they are. The last ones are deleted before the others, so that the volume is not full any more. */
const [STAY, EARLY] = [2, 4] as const
/** New ones go to the first room that is free, which belonged to the files behind those that stay. */
const NEW_FILES = 3
/** Less than the disk Worker waits before it sets room aside. That flushes too, until nothing waits any more. */
const IDLE_MS = 500

/**
 * Most files of a nearly full volume are deleted at once. Older commits still name their blocks, so the disk Worker makes
 * the flushes that they wait for by itself. New files go there afterwards, and the power is cut.
 */
export async function idleFlushes(): Promise<void> {
  const full = { file: new Recorder(), told: new Told() }
  const made = fill(full.file, full.told, IDLE_MIB, IDLE_PAGES)
  const { file: medium, told } = goOnFrom(full)
  let nearlyFullAt = 0
  await live(new RefusingFile(medium), SIZES, function* ({ store, disk }) {
    const { held } = disk.volume
    const saveAll = function* (): Generator<number, void> {
      const errno = yield* synced(store)
      if (errno !== 0) fails(FixedCheck.ROOM, "a program cannot save", `${errno}`)
      told.saved(lastStep(medium))
    }
    for (let i = made; i > made - EARLY; i--) told.remove(store, old(i))
    yield* saveAll()
    nearlyFullAt = lastStep(medium)
    for (let i = made - EARLY; i > STAY; i--) told.remove(store, old(i))
    yield* saveAll()
    if (held.count <= disk.space.unused) throw new Error("enough blocks are free")
    yield IDLE_MS
    if (held.count > disk.space.unused)
      fails(FixedCheck.SOON, "deleted blocks wait for a program", `${held.count} blocks`)
    for (let i = 1; i <= NEW_FILES; i++) {
      if (!told.put(store, `/fresh${i}`, made + i, IDLE_PAGES))
        fails(FixedCheck.ROOM, "a new file is refused although there is room")
      yield* saveAll()
    }
  })
  cutPower(medium, SIZES, told, { from: nearlyFullAt })
}

// ---- One more tree for the log since the one on its way ----

const MANY: StoreSizes = { inodes: 4096, dentries: 8192, handles: 8, pages: 256 }
const TREE_MIB = 24
const FILES = 1500
/** With names this long, renaming all files makes the log longer by more than a segment. */
const named = (round: number, i: number): string => `/${round}-${i}-`.padEnd(200, "x")
/** After so many saves with a tree each, the names are in one that both root records lead to. */
const TREES = 6
/** Single blocks that are left at the end, beside all that the volume keeps for itself. */
const [LEFT_BEFORE, LEFT_AFTER] = [250, 200] as const
/** Pages for each save on the way there. */
const STEP = 32

/**
 * A tree is on its way when many files are renamed. It gives back only the log before its own place. On a full volume one
 * more has to give back the rest, or a page is refused although there is room for it.
 */
export function oneMoreTree(): void {
  const file = new Recorder()
  const told = new Told()
  file.limit = TREE_MIB * SEGMENT
  const { store, disk } = tabOn(file, MANY)
  const { space, index } = disk.volume
  /** Blocks for contents, beside four segments, the pages in memory and a new tree with its map. */
  const left = (): number =>
    (space.segments - 4) * SEGMENT_BLOCKS - space.contents - MANY.pages - index.tree.nodes - 8
  let pages = 0
  const isAdded = (count: number): boolean => {
    const isWhole = told.put(store, "/big", 1, count, pages)
    pages += count
    return isWhole && store.sync() === 0
  }
  for (let i = 0; i < FILES; i++) told.put(store, named(0, i), 0, 0)
  disk.checkpointAt = 0
  for (let i = 0; i < TREES; i++) {
    if (!isAdded(1)) throw new Error("full too early")
    while (disk.step());
  }
  disk.checkpointAt = Infinity
  while (space.segments < TREE_MIB || left() > LEFT_BEFORE)
    if (!isAdded(STEP)) throw new Error("full too early")
  told.saved(lastStep(file))
  disk.checkpointAt = 0
  disk.step()
  disk.checkpointAt = Infinity
  for (let i = 0; i < FILES; i++) told.rename(store, named(0, i), named(1, i))
  save(store, file, told)
  if (left() < LEFT_AFTER) throw new Error("no room is left")
  if (!isAdded(1)) fails(FixedCheck.ROOM, "a page is refused although there is room")
  told.saved(lastStep(file))
  cutPower(file, MANY, told)
}
