import { fileNow } from "../../../store/clock.ts"
import { afterAll, expect, test } from "bun:test"
import { newStat, OpenFlag, Errno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { lostSince } from "../../../store/disk/disk-hold.ts"
import { NO_ERROR } from "../../../store/disk/head-values.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { msAt } from "../../../store/time.ts"
import { BadFile } from "../bad-file.ts"
import { type Mounted, mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

/**
 * A flush has failed, the system has forgotten the bytes, and the page is gone. The next mount still finds that commit, and
 * writes it again before it says that anything is saved. For that it has to read it, and the device may not give a block.
 */
const SIZES: Sizes = { inodes: 256, pages: 256 }
/** Pages of the file, and the one in the middle. */
const [PAGES, MIDDLE] = [3, 1]
const [OLD, NEW] = [1, 2]
const LOOKS_MOST = 3

interface Piece {
  readonly block: number
  readonly bytes: number
}
class Hesitating extends BadFile {
  /** So often the device does not give the block `bad`, and then it does. */
  misses = Infinity
  /** What the next flush throws. The system forgets the bytes then. */
  failure: Error | undefined
  /** Since this was last emptied. */
  readonly pieces: Piece[] = []
  override write(from: Uint8Array, options: { at: number }): number {
    this.pieces.push({ block: options.at / PAGE, bytes: from.length })
    return super.write(from, options)
  }
  override read(into: Uint8Array, options: { at: number }): number {
    try {
      return super.read(into, options)
    } catch (error) {
      if (--this.misses === 0) this.bad = -1
      throw error
    }
  }
  override flush(): void {
    const { failure } = this
    if (!failure) return super.flush()
    this.failure = undefined
    this.forget()
    throw failure
  }
}

function put(store: Programs, path: string, value: number, pages = PAGES): void {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(store.write(h, new Uint8Array(pages * PAGE).fill(value), 0)).toBe(pages * PAGE)
  store.close(h)
}
/** What each page of `/a` begins with, or the error. */
function pagesOf(store: Programs, pages = PAGES): number[] {
  const h = store.open("/a", OpenFlag.READ, 0)
  const values = Array.from({ length: pages }, (_, page) => {
    const into = new Uint8Array(PAGE)
    const count = store.read(h, into, page * PAGE)
    return count === PAGE ? into[0]! : count
  })
  store.close(h)
  return values
}
const filled = (value: number, pages = PAGES): number[] =>
  Array.from({ length: pages }, () => value)

/** Where the pages of `/a` are. */
function blocksOf({ store, disk }: Mounted, pages: number): number[] {
  const stat = newStat()
  expect(store.stat("/a", true, stat)).toBe(0)
  return Array.from({ length: pages }, (_, page) => disk.index.blockOf(stat.ino, page))
}

interface Next extends Mounted {
  readonly file: Hesitating
  /** Of `/a`, page by page. */
  readonly blocks: readonly number[]
  /** What the page has heard: since when something may be missing. Without what the mount says itself. */
  readonly doubts: number[]
  /** When the last change was made before that commit. */
  readonly savedAt: number
}
/** The last commit has a second file behind `/a`, whose contents are elsewhere. `beforeMount` can make a place bad. */
function afterFailedFlush(pages = PAGES, beforeMount = (_file: Hesitating): void => {}): Next {
  const file = new Hesitating()
  const first = mounted(file, SIZES)
  for (const path of ["/a", "/c"]) put(first.store, path, OLD, pages)
  expect(first.store.sync()).toBe(0)
  const savedAt = msAt(first.disk.index.latest, 0)
  // Then the changes of the two commits have different times.
  while (fileNow() <= savedAt + 1);
  for (const path of ["/c", "/a"]) put(first.store, path, NEW, pages)
  file.failure = new DOMException("the device fails", "UnknownError")
  expect(first.store.sync()).toBe(-Errno.IO)
  beforeMount(file)
  const { store, disk } = mounted(file, SIZES)
  const blocks = blocksOf({ store, disk }, pages)
  const doubts: number[] = []
  disk.onDoubt = () => void doubts.push(lostSince(store.w)!)
  return { file, store, disk, blocks, doubts, savedAt }
}
const afterPowerCut = ({ file }: Next): Mounted =>
  mounted(
    file.crashed(() => false),
    SIZES,
  )

test.each([1, PAGES])(
  "a commit of %i pages that no flush has covered is written again, also when the device gives a block only at a later look",
  (pages) => {
    for (let misses = 1; misses < LOOKS_MOST; misses++) {
      const next = afterFailedFlush(pages)
      Object.assign(next.file, { bad: next.blocks.at(-1), misses })
      expect(next.store.sync()).toBe(0)
      expect([next.file.bad, next.doubts, lostSince(next.store.w)]).toEqual([-1, [], undefined])
      const after = afterPowerCut(next)
      expect(lostSince(after.store.w)).toBeUndefined()
      expect(pagesOf(after.store, pages)).toEqual(filled(NEW, pages))
    }
  },
)

test("when a block of that commit stays unreadable, the page hears once that something may be missing, and all the rest is saved", () => {
  const next = afterFailedFlush()
  const { file, store, disk, blocks, doubts, savedAt } = next
  file.bad = blocks[MIDDLE]!
  expect(store.sync()).toBe(0)
  // Not since the last change: that one is missing.
  expect([doubts, lostSince(store.w)]).toEqual([[savedAt], savedAt])
  // The same after a power cut. Then a root record says that the commit counts, and the block is wrong.
  const cut = afterPowerCut(next)
  expect([cut.disk.volume.hasGap, lostSince(cut.store.w)]).toEqual([true, savedAt])
  // The page has seen it, and the file is opened again.
  disk.forgetLoss()
  expect(disk.isStillMine()).toBe(true)
  put(store, "/b", 5)
  expect(store.sync()).toBe(0)
  expect([doubts, lostSince(store.w)]).toEqual([[savedAt], undefined])
  const after = afterPowerCut(next)
  expect(pagesOf(after.store)).toEqual([NEW, -Errno.IO, NEW])
})

test("nobody hears of a doubt when the file ends before that flush returns, and the block is there at the next try", () => {
  const next = afterFailedFlush()
  const { file, store, disk, blocks, doubts } = next
  file.bad = blocks[MIDDLE]!
  file.failure = new HandleLost("ended")
  disk.save()
  expect(file.failure).toBeUndefined()
  expect(disk.isStillMine()).toBe(true)
  file.bad = -1
  expect(store.sync()).toBe(0)
  expect([doubts, lostSince(store.w)]).toEqual([[], undefined])
  expect(pagesOf(afterPowerCut(next).store)).toEqual(filled(NEW))
})

test("a block that becomes unreadable only after startup does not trigger a second warning", () => {
  // The older root record. With the newest one, which the device gives again later, the first save would end this mount.
  const { file, store, disk, blocks, doubts } = afterFailedFlush(PAGES, (file) => {
    const [, older] = readRoots(file)
    file.bad = older![R.GENERATION]! & 1
  })
  const told = lostSince(store.w)
  expect(told).toBe(msAt(disk.index.latest, 0))
  file.bad = blocks[MIDDLE]!
  expect(store.sync()).toBe(0)
  expect([doubts, lostSince(store.w)]).toEqual([[], told])
})

/** Until a mount has saved a few times, it puts nothing down. */
function saveOften(store: Programs): void {
  for (let i = 0; i < 6; i++) {
    put(store, "/b", i)
    expect(store.sync()).toBe(0)
  }
}
test.each([
  ["", false],
  [", also beside new contents that no commit names yet", true],
])(
  "a commit that this mount has flushed is saved: with a bad block of it when the file is opened again, all goes on and nobody hears of a doubt%s",
  (_, isGathering) => {
    const next = afterFailedFlush()
    const { file, store, disk, doubts } = next
    saveOften(store)
    put(store, "/a", 7)
    expect(store.sync()).toBe(0)
    put(store, "/b", 8)
    if (isGathering) disk.putDown()
    expect(disk.isGathering).toBe(isGathering)
    file.forget()
    file.bad = blocksOf(next, PAGES)[MIDDLE]!
    expect(disk.isStillMine()).toBe(true)
    expect(store.sync()).toBe(0)
    expect([doubts, lostSince(store.w)]).toEqual([[], undefined])
    expect(pagesOf(afterPowerCut(next).store)).toEqual(filled(7))
  },
)

/** What this mount has written for `/a` when its file ends, and no flush has covered. */
const OWN: Record<string, (next: Pick<Next, "file" | "disk">) => void> = {
  "a commit": ({ file, disk }) => {
    file.failure = new HandleLost("ended")
    disk.save()
  },
  "contents that no commit names yet": ({ file, disk }) => {
    disk.putDown()
    expect(disk.isGathering).toBe(true)
    file.forget()
  },
}
test.each(Object.entries(OWN))(
  "while the device does not give a block of %s, a sync of the same mount fails, and it succeeds once the block is there",
  (_, write) => {
    const next = afterFailedFlush()
    const { file, store, disk, doubts } = next
    saveOften(store)
    put(store, "/a", 7)
    write(next)
    expect(disk.isStillMine()).toBe(true)
    file.bad = blocksOf(next, PAGES)[MIDDLE]!
    for (let i = 0; i < 2; i++) expect([store.sync(), disk.refusal]).toEqual([-Errno.IO, Errno.IO])
    // It is not a loss: the page hears that a save was refused, as long as nothing is gone.
    expect([doubts, lostSince(store.w)]).toEqual([[], undefined])
    file.bad = -1
    expect([store.sync(), disk.refusal]).toEqual([0, NO_ERROR])
    put(store, "/b", 9)
    expect(store.sync()).toBe(0)
    expect(pagesOf(afterPowerCut(next).store)).toEqual(filled(7))
  },
)

/** More than two of the longest writes that a save makes. */
const [MANY, LONGEST] = [600, SEGMENT]
const ROOMY: Sizes = { inodes: 64, pages: 2 * MANY }
/** Turns the order of the pages round, so that each lies on the disk before the one that comes before it in the file. */
function putFromEnd(store: Programs, path: string, value: number): void {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  for (let page = MANY - 1; page >= 0; page--)
    expect(store.write(h, new Uint8Array(PAGE).fill(value), page * PAGE)).toBe(PAGE)
  store.close(h)
}
test.each(Object.entries(OWN))(
  "pages that a program wrote from the last to the first go to the disk again in its order, in no more pieces than at first, and in none longer than those of a save: %s",
  (_, write) => {
    const file = new Hesitating()
    const next = { file, ...mounted(file, ROOMY) }
    const { store, disk } = next
    saveOften(store)
    putFromEnd(store, "/a", 7)
    file.pieces.length = 0
    write(next)
    const first = file.pieces.splice(0)
    expect(disk.isStillMine()).toBe(true)
    expect(store.sync()).toBe(0)
    const isOfFile = new Set(blocksOf(next, MANY))
    const contents = (pieces: readonly Piece[]): Piece[] =>
      pieces.filter(({ block }) => isOfFile.has(block))
    const again = contents(file.pieces)
    const [lengths, places] = [again.map(({ bytes }) => bytes), again.map(({ block }) => block)]
    expect(lengths.reduce((sum, bytes) => sum + bytes)).toBe(MANY * PAGE)
    expect(again.length).toBeLessThanOrEqual(contents(first).length)
    expect(Math.max(...lengths)).toBeLessThanOrEqual(LONGEST)
    expect(places).toEqual(places.toSorted((a, b) => a - b))
    const after = mounted(
      file.crashed(() => false),
      ROOMY,
    )
    expect(pagesOf(after.store, MANY)).toEqual(filled(7, MANY))
  },
)
