/** Allocation as the disk Worker saves, evicts or frees pages between steps. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import { COLD_MAP, Errno, Head, InodeField, OpenFlag, PAGE, PAGE_WORDS } from "../core.ts"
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
