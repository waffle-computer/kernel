/** Allocation as the disk Worker saves, evicts or frees pages between steps. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import {
  COLD_MAP,
  Head,
  InodeField,
  PAGE,
  PAGE_WORDS,
  STEP_PAGES,
} from "../../../kernel/tables/store.ts"
import { type World, worldOn } from "../world.ts"
import { AllocationDisk } from "./allocation-disk.ts"
import { TimedCore } from "./checked.ts"
import type { Findings } from "./findings.ts"
import { OwnPage } from "./own-page.ts"
import type { Page } from "./page-allocation.ts"
import {
  allocate,
  blocksOf,
  bytesOf,
  close,
  fstat,
  makeFarApart,
  open,
  parking,
  readAt,
  resize,
} from "./programs.ts"

const BLOCK_BYTES = 512
const SAVED = "/saved"
const FILE = "/open/reserved"

export function besideDisk(run: (disk: AllocationDisk) => void, memoryPages?: number): void {
  const previous = parking.park
  const disk = new AllocationDisk(memoryPages)
  parking.park = disk.load
  try {
    run(disk)
  } finally {
    parking.park = previous
    disk.end()
  }
}

/** Evict only the leaf and its data so that a double map stays resident. */
export function resizeSaved(
  f: Findings,
  make: (world: World) => Page,
  disk: AllocationDisk,
  start: number,
  length: number,
  size: number,
): void {
  const world = worldOn(disk.mount)
  const h = new Hand(false).with(world)
  const page = make(world)
  const fd = page.open(SAVED, Open.CREAT, true)
  const peer = open(h, SAVED, Open.CREAT)
  f.isTrue("open both descriptors", fd >= 0 && peer >= 0)
  disk.save()
  const { core } = page.world.kernel
  if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
  const { at, store } = world
  const inode = at.inode + world.rowOf(SAVED) * InodeField.WORDS
  let resized = false
  core.afterFirstStep(() => {
    disk.save()
    const outer = store[inode + InodeField.DOUBLE]!
    if (start > 0) f.isTrue("the outer map is resident", outer > 0)
    const word = start === 0 ? inode + InodeField.INDIRECT : at.page + outer * PAGE_WORDS
    const leaf = store[word]!
    if (leaf <= 0) throw new Error("no first batch to evict")
    disk.evict(leaf)
    f.equal("the saved leaf left memory", store[word], COLD_MAP)
    f.equal("the outer map stayed resident", store[inode + InodeField.DOUBLE], outer)
    f.equal("resize between batches", resize(h, peer, size), 0)
    resized = true
  })
  f.equal("allocate", page.allocate(fd, start, length), 0)
  f.isTrue("the other descriptor resized the file", resized)
  f.equal("length", h.look(SAVED).size, start + length)
  f.equal("stat the reservation", fstat(h, peer), 0)
  f.equal("every requested block is backed", blocksOf(h), length / BLOCK_BYTES)
  f.equal("close the other descriptor", close(h, peer), 0)
  f.equal("close", page.close(fd), 0)
  f.isWhole(h)
}

export enum Save {
  WhenAsked,
  DuringCount,
  OneShort,
}

/** A pending truncate only returns its pages to the shared budget at commit.
 * A program can wait for that save while the page fills a counted hole. */
export function afterSave(
  f: Findings,
  disk: AllocationDisk,
  length: number,
  limit: number,
  cache: number,
  save: Save,
): void {
  const world = worldOn(disk.mount, { pages: cache })
  const h = new Hand(false).with(world)
  const released = 4
  const short = save === Save.OneShort ? 1 : 0
  world.root.mount("/open", limit + released, 0o777)
  const fd = open(h, FILE, Open.CREAT)
  const saved = open(h, SAVED, Open.CREAT)
  f.isTrue("open the two files", fd >= 0 && saved >= 0)
  makeFarApart(h, FILE)
  disk.save()
  const keep = h.head(Head.DISK_FREE) - limit + short
  f.isTrue("room for the saved file", keep > 0)
  f.equal("charge the shared budget", allocate(h, saved, 0, (keep + released) * PAGE), 0)
  disk.save()
  f.equal("budget before the truncate", h.head(Head.DISK_FREE), limit - released - short)
  f.equal("truncate before the count", resize(h, saved, keep * PAGE), 0)
  const { rust } = new OwnPage(world)
  const writer = rust.open(FILE, OpenFlag.WRITE, 0o644, { acts: ActsAs.Itself })!
  f.isTrue("open the writer", writer > 0)
  const { core } = world.kernel
  if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
  f.equal("stat before the write", fstat(h, fd), 0)
  const before = blocksOf(h)
  const offset = length - 2
  core.afterFirstStep(() => {
    f.equal("fill a counted hole", rust.write(writer, new Uint8Array([42]), offset), 1)
    if (save === Save.DuringCount) disk.save()
  })
  let saves = 0
  parking.park = () => {
    if (h.head(Head.SYNC_WANT) === h.head(Head.SYNC_DONE)) return disk.load()
    disk.save()
    saves++
  }
  const errno = allocate(h, fd, 0, length)
  f.equal("allocation after saving", errno, save === Save.OneShort ? Errno.NOSPC : 0)
  f.equal("saves requested by the program", saves, save === Save.DuringCount ? 0 : 1)
  f.equal("the save returned the truncated pages", h.head(Head.DISK_FREE), limit - short)
  f.equal("stat the allocation", fstat(h, fd), 0)
  const pages = Math.ceil(length / PAGE)
  if (save === Save.OneShort)
    f.equal("only the writer took a page", blocksOf(h), before + PAGE / BLOCK_BYTES)
  else f.equal("the entire range is backed", blocksOf(h), pages * (PAGE / BLOCK_BYTES))
  f.equal("read the counted hole", readAt(h, fd, offset, 1), 0)
  f.equal("the writer's byte survived", bytesOf(h)[0], 42)
  f.equal("close writer", rust.close(writer), 0)
  f.equal("close saved file", close(h, saved), 0)
  f.equal("close", close(h, fd), 0)
  f.isWhole(h)
}

/** The last page and its leaf disappear in the cut case. Both counted holes
 * are below the cut, so their new bytes must survive either outcome. */
export function duringRecount(
  f: Findings,
  disk: AllocationDisk,
  length: number,
  limit: number,
  cache: number,
  cut: boolean,
): void {
  const world = worldOn(disk.mount, { pages: cache })
  const h = new Hand(false).with(world)
  world.root.mount("/open", limit + 4, 0o777)
  const fd = open(h, FILE, Open.CREAT)
  const saved = open(h, SAVED, Open.CREAT)
  f.isTrue("open both files", fd >= 0 && saved >= 0)
  makeFarApart(h, FILE)
  disk.save()
  const keep = h.head(Head.DISK_FREE) - limit
  f.isTrue("saved file has at least one page", keep > 0)
  f.equal("charge all but the exact request", allocate(h, saved, 0, keep * PAGE), 0)
  disk.save()
  f.equal("exact fit", h.head(Head.DISK_FREE), limit)
  f.equal("sparse length", h.look(FILE).size, length)
  const { rust } = new OwnPage(world)
  const options = { acts: ActsAs.Itself }
  const writer = rust.open(FILE, OpenFlag.WRITE, 0o644, options)!
  const other = rust.open(SAVED, OpenFlag.WRITE, 0o644, options)!
  f.isTrue("open both writers", writer > 0 && other > 0)
  const { core } = world.kernel
  if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
  const first = length - 2
  const second = first - STEP_PAGES * PAGE
  const retained = length - 1 - PAGE_WORDS * PAGE
  const overwrite = (value: number) =>
    f.equal(
      "dirty the same saved page",
      rust.write(other, new Uint8Array(PAGE).fill(value), 0),
      PAGE,
    )
  const fillAndSave = (at: number, value: number) => {
    f.equal("fill a counted hole", rust.write(writer, new Uint8Array([value]), at), 1)
    disk.save()
    f.equal("budget restored", h.head(Head.DISK_FREE), limit)
  }
  // The first count and the recount each visit the high pages first.
  const steps = [
    () => overwrite(7),
    () => fillAndSave(first, 42),
    () => {
      if (cut) f.equal("cut before recount", rust.truncate(writer, length - 1), 0)
      overwrite(8)
    },
    () => fillAndSave(second, 43),
  ]
  parking.park = () => {
    if (h.head(Head.SYNC_WANT) === h.head(Head.SYNC_DONE)) return disk.load()
    disk.save()
  }
  let step = 0
  core.beforeTime = () => {
    const action = steps[step++]
    if (step === steps.length) core.beforeTime = undefined
    action!()
  }
  const result = allocate(h, fd, 0, length)
  core.beforeTime = undefined
  f.equal("both rounds ran", step, steps.length)
  const checkData = () => {
    checkByte(f, h, fd, first, 42)
    checkByte(f, h, fd, second, 43)
    checkByte(f, h, fd, retained, 1)
    checkByte(f, h, saved, 0, 8)
  }
  if (result !== 0) {
    f.equal("only a space refusal is allowed", result, Errno.NOSPC)
    f.equal("no growth on refusal", h.look(FILE).size, cut ? length - 1 : length)
    checkData()
    f.equal("retry without writers", allocate(h, fd, 0, length), 0)
  }
  f.equal("full length on success", h.look(FILE).size, length)
  f.equal("stat after success", fstat(h, fd), 0)
  f.equal("no holes left", blocksOf(h), Math.ceil(length / PAGE) * (PAGE / BLOCK_BYTES))
  checkData()
  checkByte(f, h, fd, length - 1, cut ? 0 : 1)
  f.equal("close writer", rust.close(writer), 0)
  f.equal("close overwriter", rust.close(other), 0)
  f.equal("close saved file", close(h, saved), 0)
  f.equal("close target", close(h, fd), 0)
  f.isWhole(h)
}

function checkByte(f: Findings, h: Hand, fd: number, at: number, expected: number): void {
  f.equal("read surviving byte", readAt(h, fd, at, 1), 0)
  f.equal("data at " + at, bytesOf(h)[0], expected)
}
