import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { OpenFlag, PAGE, StoreErrno as Errno } from "../../kernel/core.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { NotWritten, SEGMENT, SEGMENT_BLOCKS, Space } from "../../../store/disk/space.ts"
import { mapBlocksFor } from "../../../store/disk/space-map.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { Programs as VolumePrograms } from "../programs.ts"

await chooseForFile(afterAll)

/** A volume whose file can't grow any more takes changes until only what is promised is still free, wherever that lies. */

const SIZES = { inodes: 256, pages: 256 }
/** Whole segments that only the log may have: the one it is in, the next one, and two for while a tree is on its way. */
const FOR_LOG = 4
const HANG_MS = 60_000

function limited(mib: number): MemoryFile {
  const file = new MemoryFile()
  file.limit = mib * SEGMENT
  return file
}
function open(store: VolumePrograms, path: string): number {
  return store.open(path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644)
}
/** One page fits in a single call. A full volume is the only reason to stop writing. */
function accepted(result: number, wanted: number): boolean {
  if (result === -Errno.NOSPC) return false
  expect(result).toBe(wanted)
  return true
}
/** Blocks that contents could still get, beside those that must stay free for unsaved pages and the next tree with its map. */
function roomLeft({ volume }: SharedDisk): number {
  const { segments, contents } = volume.space
  const blocks = (segments - FOR_LOG) * SEGMENT_BLOCKS - contents
  return blocks - SIZES.pages - volume.index.tree.nodes - mapBlocksFor(segments)
}

/** Add a page to one file and sync, again and again, until that is refused. The number of pages. */
function records(mib: number, hasCounter: boolean): number {
  const file = limited(mib)
  const { store, disk } = mounted(file, SIZES)
  const [record, counter] = [open(store, "/record"), open(store, "/counter")]
  expect(Math.min(record, counter)).toBeGreaterThan(0)
  const page = new Uint8Array(PAGE)
  let count = 0
  const isTaken = (h: number, at: number): boolean =>
    accepted(store.write(h, page.fill(count % 251), at), PAGE) && accepted(store.sync(), 0)
  while (isTaken(record, count * PAGE)) {
    count++
    while (disk.step());
    if (hasCounter && !isTaken(counter, 0)) break
  }
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  const after = mounted(file, SIZES).store
  const h = after.open("/record", OpenFlag.READ, 0)
  expect(h).toBeGreaterThan(0)
  for (let i = 0; i < count; i++) {
    expect(after.read(h, page, i * PAGE)).toBe(PAGE)
    expect([i, page[0], page[PAGE - 1]]).toEqual([i, i % 251, i % 251])
  }
  return count
}

test(
  "a program that syncs after every record gets as much of a volume when it also writes over a small file each time",
  () => {
    const alone = records(16, false)
    expect(alone).toBeGreaterThan(10 * SEGMENT_BLOCKS)
    expect(records(16, true)).toBeGreaterThan(alone * 0.95)
  },
  HANG_MS,
)

/** Numbers below `end`, the same in every run. */
function randomFrom(seed: number): (end: number) => number {
  let state = Math.imul(seed, 2654435761) >>> 0
  return (end) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 8) % end
  }
}
/** Files that grow, are written over and deleted, and what is in them. */
class Programs {
  readonly file: MemoryFile
  readonly refusals: number[] = []
  private readonly random: (end: number) => number
  private readonly files = new Map<string, number[]>()
  private store!: VolumePrograms
  private disk!: SharedDisk
  constructor(
    seed: number,
    private readonly most: number,
  ) {
    this.random = randomFrom(seed)
    this.file = limited(10 + this.random(12))
    this.reopen()
  }
  private reopen(): void {
    Object.assign(this, mounted(this.file, SIZES))
  }
  private hear(errno: number): void {
    if (errno === 0) return
    expect(errno).toBe(-Errno.NOSPC)
    this.refusals.push(roomLeft(this.disk))
  }
  step(): void {
    const { random } = this
    const path = `/${random(40)}`
    // Mostly full: more is deleted only after every other refusal.
    if (random(100) < (this.refusals.length % 2 === 0 ? 4 : 40)) this.delete(path)
    else this.write(path)
    this.hear(this.store.sync())
    if (random(3) > 0) while (this.disk.step());
    if (random(400) === 0 && accepted(this.store.sync(), 0)) this.reopen()
  }
  private delete(path: string): void {
    if (this.files.delete(path)) expect(this.store.unlink(path)).toBe(0)
  }
  private write(path: string): void {
    const { random, store } = this
    const h = open(store, path)
    if (h < 0) return this.hear(h)
    const pages = this.files.get(path) ?? []
    this.files.set(path, pages)
    const at = random(3) > 0 ? pages.length : random(pages.length + 1)
    const value = 1 + random(250)
    const wanted = (1 + random(this.most)) * PAGE
    const wrote = store.write(h, new Uint8Array(wanted).fill(value), at * PAGE)
    expect(store.close(h)).toBe(0)
    if (wrote < 0) return this.hear(wrote)
    expect(wrote % PAGE).toBe(0)
    for (let i = 0; i < wrote / PAGE; i++) pages[at + i] = value
    if (wrote < wanted) this.hear(-Errno.NOSPC)
  }
  checkSaved(): void {
    expect(check(this.store).concat(checkDisk(this.store, this.disk))).toEqual([])
    expect(this.store.sync()).toBe(0)
    this.reopen()
    const page = new Uint8Array(PAGE)
    for (const [path, pages] of this.files) {
      const h = this.store.open(path, OpenFlag.READ, 0)
      expect(h).toBeGreaterThan(0)
      expect(this.store.size(h)).toBe(pages.length * PAGE)
      const found = pages.map((_, i) =>
        this.store.read(h, page, i * PAGE) === PAGE ? page[0] : -1,
      )
      expect([path, found]).toEqual([path, pages])
      this.store.close(h)
    }
  }
}

test.each([1, 17, 510, 525, 570].flatMap((seed) => [16, 100].map((most) => [seed, most] as const)))(
  "nothing is refused as long as there is room for it, seed %i with up to %i pages at once",
  (seed, most) => {
    const programs = new Programs(seed, most)
    for (let i = 0; i < 4000 && programs.refusals.length < 20; i++) programs.step()
    expect(programs.refusals.length).toBeGreaterThan(0)
    expect(programs.refusals.filter((left) => left > 0)).toEqual([])
    programs.checkSaved()
  },
  HANG_MS,
)

const MIB = 8
/** The space of a file that has as much as it gets. */
function wholeSpace(file: MemoryFile): Space {
  const space = new Space(file)
  expect(space.ensure(MIB * SEGMENT_BLOCKS)).toBe(Errno.NOSPC)
  expect(space.segments).toBe(MIB)
  return space
}
/** A log in two segments, two empty ones, and every second block free in all others. */
function inPieces(space: Space): Space {
  const others = space.segments - 4
  for (let block = 1; block < others * SEGMENT_BLOCKS; block += 2)
    if (!space.isUsed(block)) space.mark(block, 1)
  space.takeSegment()
  space.takeSegment()
  expect(space.empty).toBe(2)
  return space
}

test("contents leave a log the segment that it will need next", () => {
  const space = wholeSpace(limited(MIB))
  space.takeSegment()
  const fill = (): void => {
    for (;;) space.take(SEGMENT_BLOCKS)
  }
  expect(fill).toThrow(NotWritten)
  expect(space.empty).toBe(3)
})

test("a tree takes single blocks before one of the last empty segments, also when nobody knows yet that the file can't grow", () => {
  const file = limited(MIB)
  file.truncate(MIB * SEGMENT)
  const space = inPieces(new Space(file))
  for (let i = 0; i < 100; i++) expect(space.takeForTree(16).count).toBe(1)
  expect(space.empty).toBe(2)
})

test("a file that can't grow is not asked again for every block, and used as before once it can", () => {
  const file = limited(MIB)
  const space = inPieces(wholeSpace(file))
  let asked = 0
  file.truncate = (size) => {
    asked++
    MemoryFile.prototype.truncate.call(file, size)
  }
  for (let i = 0; i < 100; i++) expect(space.take(16).count).toBe(1)
  expect(asked).toBe(0)
  file.limit = 2 * MIB * SEGMENT
  expect(space.ensure(3 * SEGMENT_BLOCKS)).toBe(0)
  for (let i = 0; i < 40; i++) expect(space.take(16).count).toBe(16)
})

test("on a full volume a new tree is written only when that gives something back", () => {
  const { store, disk } = mounted(limited(MIB), SIZES)
  const big = open(store, "/big")
  expect(big).toBeGreaterThan(0)
  const page = new Uint8Array(PAGE).fill(1)
  for (let i = 0; accepted(store.write(big, page, i * PAGE), PAGE); i++) {
    if (!accepted(store.sync(), 0)) break
  }
  expect(disk.isRefusing).toBe(true)
  const { checkpoints } = disk
  for (let i = 0; i < 2 * SEGMENT_BLOCKS; i++) {
    expect(store.chmod("/big", i % 2 === 0 ? 0o600 : 0o644)).toBe(0)
    expect(store.sync()).toBe(0)
    while (disk.step());
  }
  // The log grows by a block each time.
  expect(disk.checkpoints - checkpoints).toBeLessThanOrEqual(3)
})

test("while a volume takes more, all pages in memory and a tree in which everything is new still fit", () => {
  const sizes = { inodes: 4096, pages: 256 }
  const { store, disk } = mounted(limited(MIB), sizes)
  const names = Array.from({ length: 3900 }, (_, i) => `/a-name-of-some-length-${i}`)
  for (const name of names) expect(store.close(open(store, name))).toBe(0)
  expect(store.sync()).toBe(0)
  disk.checkpointAt = 1
  while (disk.step());
  const { space, index } = disk.volume
  expect(index.tree.nodes).toBeGreaterThan(150)
  const h = open(store, "/big")
  expect(h).toBeGreaterThan(0)
  const page = new Uint8Array(PAGE).fill(1)
  for (let i = 0; accepted(store.write(h, page, i * PAGE), PAGE) && !disk.isRefusing; i++) {
    expect(store.sync()).toBe(0)
    if (!disk.isRefusing)
      expect(space.free).toBeGreaterThan(sizes.pages + index.tree.nodes + mapBlocksFor(MIB))
    while (disk.step());
  }
  expect(disk.isRefusing).toBe(true)
  for (const name of names) expect(store.chmod(name, 0o600)).toBe(0)
  expect(store.sync()).toBe(0)
  while (disk.step());
  expect(space.empty).toBeGreaterThanOrEqual(2)
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
})
