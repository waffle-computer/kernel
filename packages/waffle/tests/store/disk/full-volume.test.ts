import { expect, test } from "bun:test"
import {
  check,
  checkDisk,
  OpenFlag,
  PAGE,
  ROOT_INO,
  StoreErrno as Errno,
  type StoreSizes as Sizes,
  type SharedStore,
} from "../../kernel/core.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { SEGMENT, SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"

/** A volume whose file can't grow any more takes changes until only what is promised is still free, wherever that lies. */

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
/** Whole segments that only the log may have: the one it is in, the next one, and two for while a tree is on its way. */
const FOR_LOG = 4
const HANG_MS = 60_000

function limited(mib: number): MemoryFile {
  const file = new MemoryFile()
  file.limit = mib * SEGMENT
  return file
}
function open(store: SharedStore, path: string): number {
  return store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644)
}
/** Blocks that contents could still get, beside those that must stay free for unsaved pages and the next tree. */
function roomLeft({ volume }: SharedDisk): number {
  const { segments, contents } = volume.space
  const blocks = (segments - FOR_LOG) * SEGMENT_BLOCKS - contents
  return blocks - SIZES.pages - volume.index.tree.nodes
}

/** Add a page to one file and sync, again and again, until that is refused. The number of pages. */
function records(mib: number, hasCounter: boolean): number {
  const file = limited(mib)
  const { store, disk } = mounted(file, SIZES)
  const [record, counter] = [open(store, "/record"), open(store, "/counter")]
  const page = new Uint8Array(PAGE)
  let count = 0
  const isTaken = (h: number, at: number): boolean =>
    store.write(h, page.fill(count % 251), at) === PAGE && store.sync() === 0
  while (isTaken(record, count * PAGE)) {
    count++
    while (disk.step());
    if (hasCounter && !isTaken(counter, 0)) break
  }
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  const after = mounted(file, SIZES).store
  const h = open(after, "/record")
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
  private store!: SharedStore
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
    if (random(400) === 0 && this.store.sync() === 0) this.reopen()
  }
  private delete(path: string): void {
    if (this.files.delete(path)) expect(this.store.unlink(ROOT_INO, path)).toBe(0)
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
    const wrote = Math.max(0, store.write(h, new Uint8Array(wanted).fill(value), at * PAGE))
    for (let i = 0; i < wrote / PAGE; i++) pages[at + i] = value
    if (wrote < wanted) this.hear(-Errno.NOSPC)
    store.close(h)
  }
  checkSaved(): void {
    expect(check(this.store).concat(checkDisk(this.store, this.disk))).toEqual([])
    expect(this.store.sync()).toBe(0)
    this.reopen()
    const page = new Uint8Array(PAGE)
    for (const [path, pages] of this.files) {
      const h = open(this.store, path)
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
