/** All files in memory have a budget together, whatever volume they are in. Only the system's own files have a room beside it. */
import { type Mounts, requiredVolumes } from "../kernel/core/volume-calls.ts"
import { afterAll, expect, test } from "bun:test"
import { Making } from "../../kernel/core/making.ts"
import { openVolume } from "../../store/disk/volume.ts"
import { check } from "../kernel/audit/store.ts"
import { DISK_OWNER } from "../../kernel/tables/layout.ts"
import { FIRST_VOLUME, MountField, MountState, PAGE } from "../../kernel/tables/store.ts"
import { kernelLayout } from "../../kernel/tables/memory.ts"
import { mountRow, volumeIn } from "../../kernel/tables/mounts.ts"
import { newStat, OpenFlag, Errno as StoreErrno } from "../../kernel/tables/files.ts"
import { diskSide } from "../kernel/disk-side.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { newWorker, tablesFor, WORKER } from "../kernel/world.ts"
import { expectDiskCore, expectPages } from "./disk/checked.ts"
import { MemoryFile } from "./memory-file.ts"
import { Programs } from "./programs.ts"

await chooseForFile(afterAll)

/** Pages of the cache, where files in memory may have only a part beside a saved volume. */
const CACHE = 256
const SIZES = { processes: 32, pipes: 16, blocks: 32, rows: 256, pages: CACHE }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE
const FULL = -StoreErrno.NOSPC

interface Wanted {
  readonly pages: number
  readonly hasOwnRoom?: boolean
}
interface Budget {
  readonly store: Programs
  readonly volumes: Mounts
  mount(path: string, wanted: Wanted): void
  /** So many pages count for all files in memory together. */
  taken(): number
}
/** Volumes in memory beside a saved one, when all together may have `memoryPages`. */
function inBudget(memoryPages: number, wanted: Readonly<Record<string, Wanted>>): Budget {
  const at = kernelLayout(SIZES)
  const memory = tablesFor(at)
  const { make } = diskSide(memory, at)
  const file = new MemoryFile()
  const disk = openVolume(memory, at, DISK_OWNER + 1, file, memoryPages, undefined, make)
  expectDiskCore(disk)
  const world = newWorker(memory, at, WORKER, [])
  const store = new Programs(world, disk)
  const mount = (path: string, how: Wanted): void =>
    expect(store.make({ kind: Making.MOUNT, path, mode: 0o755, ...how })).toBe(0)
  for (const [path, how] of Object.entries(wanted)) {
    expect(store.mkdir(path, 0o755)).toBe(0)
    mount(path, how)
  }
  return {
    store,
    volumes: requiredVolumes(world),
    mount,
    taken: () => store.w[mountRow(FIRST_VOLUME) + MountField.PAGES]!,
  }
}
/** The volume reached by a program through this directory. */
function mountedAt(store: Programs, path: string): number {
  const stat = newStat()
  expect(store.stat(path, true, stat)).toBe(0)
  const volume = volumeIn(store.w, store.at, stat.row)
  expect(volume).toBeGreaterThan(FIRST_VOLUME)
  expect(store.w[mountRow(volume) + MountField.ROOT]).toBe(stat.row)
  return volume
}
/** Writes pages into a new file until there is no room, or it has `most`. Answers how many it got. */
function fill(store: Programs, path: string, most: number): number {
  const handle = store.open(path, NEW, 0o644)
  expect(handle).toBeGreaterThan(0)
  const values: number[] = []
  let pages = 0
  for (; pages < most; pages++) {
    const value = 1 + (pages % 255)
    const written = store.write(handle, new Uint8Array(PAGE).fill(value), pages * PAGE)
    if (written === FULL) break
    expect(written).toBe(PAGE)
    values.push(value)
  }
  expect(store.close(handle)).toBe(0)
  expectPages(store, path, values)
  return pages
}
/** Files of one page, until there is no room. Answers how many. */
function fillPages(store: Programs, path: string): number {
  for (let count = 0; ; count++) {
    const handle = store.open(`${path}/${count}`, NEW, 0o644)
    expect(handle).toBeGreaterThan(0)
    const written = store.write(handle, new Uint8Array(PAGE).fill(1), 0)
    expect(store.size(handle)).toBe(written === PAGE ? PAGE : 0)
    expect(store.close(handle)).toBe(0)
    if (written === PAGE) continue
    expect(written).toBe(FULL)
    return count
  }
}

// The last one is more than the whole cache, so the disk Worker has to keep most of it.
test.each([12, CACHE / 2 + 12, CACHE * 2])(
  "beside a saved volume all mounts share a budget of %p pages, and no page is missing",
  (memoryPages) => {
    const each = { pages: memoryPages }
    const { store, taken } = inBudget(memoryPages, { "/m": each, "/n": each })
    expect(fill(store, "/m/a", 5)).toBe(5)
    fill(store, "/n/a", memoryPages)
    // Also the pages that only say where the others are.
    expect(taken()).toBe(memoryPages)
    expect([fill(store, "/m/b", 1), fill(store, "/n/b", 1)]).toEqual([0, 0])
    expect(fill(store, "/saved", 20)).toBe(20)
    expect(taken()).toBe(memoryPages)
    expect(store.unlink("/m/a")).toBe(0)
    expect(fill(store, "/n/b", 9)).toBe(5)
    expect(check(store)).toEqual([])
  },
)

test.each([0, 1, 12])(
  "the system's own files have their room beside a budget of %p pages, full or not",
  (memoryPages) => {
    const OWN = 5
    const pages = memoryPages
    const { store, volumes, mount, taken } = inBudget(memoryPages, {
      "/m": { pages },
      "/own": { pages: OWN, hasOwnRoom: true },
    })
    const empty = { blocks: OWN, free: OWN, available: OWN }
    expect(store.room("/own")).toEqual(empty)
    expect(fillPages(store, "/m")).toBe(memoryPages)
    expect(store.room("/own")).toEqual(empty)
    // As many as it may have and no more, and nothing of the budget.
    expect(fillPages(store, "/own")).toBe(OWN)
    expect(store.room("/own")).toEqual({ blocks: OWN, free: 0, available: 0 })
    expect(taken()).toBe(memoryPages)
    // What is deleted there is no room for programs.
    expect(store.unlink("/own/0")).toBe(0)
    expect(store.room("/own")).toMatchObject({ free: 1 })
    expect(taken()).toBe(memoryPages)
    // Whatever is mounted next in its row is an ordinary one.
    const own = mountedAt(store, "/own")
    expect(volumes.unmount("/own")).toBe(0)
    expect(store.w[mountRow(own) + MountField.STATE]).toBe(MountState.FREE)
    mount("/own", { pages: OWN })
    expect(mountedAt(store, "/own")).toBe(own)
    expect(fillPages(store, "/own")).toBe(0)
    expect(check(store)).toEqual([])
  },
)

test.each([12, CACHE / 2 + 12])(
  "a mount without a limit of its own may have the whole budget of %p pages",
  (memoryPages) => {
    const { store, volumes } = inBudget(memoryPages, {})
    expect(store.mkdir("/m", 0o755)).toBe(0)
    const volume = volumes.mount("/m")
    expect(mountedAt(store, "/m")).toBe(volume)
    expect(store.room("/m")).toMatchObject({ blocks: memoryPages, free: memoryPages })
  },
)
