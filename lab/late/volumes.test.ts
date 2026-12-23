/** Mounts without programs: a Worker that dies at any word, a disk that must not hear of them, and random calls. */
import { expect, test } from "bun:test"
import { check, checkDisk } from "../files/src/shared/check.ts"
import type { SharedDisk } from "../files/src/shared/disk.ts"
import { loseDisk } from "../files/src/shared/disk-state.ts"
import { Head, layoutOf, PAGE, type Sizes } from "../files/src/shared/layout.ts"
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { Errno, FileType, newStat, OpenFlag, ROOT_INO, type Store } from "../files/src/store.ts"
import { MemoryFile } from "../files/test/memory-file.ts"
import { Volumes } from "./volumes.ts"

class Stopped extends Error {}
const DEAD = 2
const NEXT = 3
const DISK = 9
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
/** A Worker that stops for good before or after one of the words it changes. */
class DoomedStore extends SharedStore {
  steps = 0
  stopAt = Infinity
  private step(): void {
    if (this.steps++ === this.stopAt) throw new Stopped()
  }
  protected override set(address: number, value: number): void {
    this.step()
    super.set(address, value)
    this.step()
  }
  protected override mark(count: number): void {
    this.step()
    super.mark(count)
    this.step()
  }
}
function put(store: Store, path: string, size: number, value = 1): number {
  const handle = store.open(ROOT_INO, path, NEW, 0o644)
  if (handle < 0) return handle
  const n = store.write(handle, new Uint8Array(size).fill(value), 0)
  store.close(handle)
  return n
}
function listed(store: Store, path: string): string[] {
  const names: string[] = []
  const handle = store.open(ROOT_INO, path || "/", OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  if (handle < 0) return [String(handle)]
  store.readdir(handle, 0, (name) => names.push(name) > 0)
  store.close(handle)
  return names.filter((name) => !name.startsWith(".")).sort()
}
/** Everything below a directory: names, types, link counts, sizes and contents. */
function tree(store: Store, path: string): string[] {
  const found = newStat()
  return listed(store, path).flatMap((name) => {
    const inner = `${path}/${name}`
    store.stat(ROOT_INO, inner, false, found)
    const row = `${inner} ${found.type} ${found.mode.toString(8)} ${found.nlink} ${found.size}`
    if (found.type === FileType.DIR) return [row].concat(tree(store, inner))
    if (found.type === FileType.LINK) return [`${row} ${store.readlink(ROOT_INO, inner)}`]
    const bytes = new Uint8Array(found.size)
    const handle = store.open(ROOT_INO, inner, OpenFlag.READ, 0)
    store.read(handle, bytes, 0)
    store.close(handle)
    return [`${row} ${Bun.hash(bytes)}`]
  })
}

const LONG = "a-long-name-".repeat(9)
function fresh(): { dead: DoomedStore; next: SharedStore; free: () => number[] } {
  const at = layoutOf({ inodes: 64, dentries: 128, handles: 32, pages: 256 })
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const next = new SharedStore(memory, at, NEXT)
  next.mkdir(ROOT_INO, "/m", 0o755)
  put(next, "/m/old", 5000)
  put(next, "/a", 5000)
  return { dead: new DoomedStore(memory, at, DEAD), next, free: () => [Head.PAGES_LEFT].map((field) => next.w[field]!) }
}
function fillVolume(store: SharedStore): void {
  expect(new Volumes(store).mount("/m", { pages: 40 })).toBe(1)
  store.mkdir(ROOT_INO, "/m/d", 0o755)
  store.mkdir(ROOT_INO, "/m/d/e", 0o755)
  put(store, "/m/d/e/f", 30_000)
  put(store, `/m/${LONG}`, 9000)
  store.link(ROOT_INO, "/m/d/e/f", ROOT_INO, "/m/linked")
  store.symlink("d/e", ROOT_INO, "/m/to")
}
const CHANGES: Readonly<Record<string, readonly [prepare: (store: SharedStore) => unknown, change: (store: SharedStore) => unknown]>> = {
  mount: [() => {}, (s) => new Volumes(s).mount("/m")],
  unmount: [fillVolume, (s) => new Volumes(s).unmount("/m")],
  "write into it": [fillVolume, (s) => put(s, "/m/new", 20_000)],
  "remove from it": [fillVolume, (s) => s.unlink(ROOT_INO, `/m/${LONG}`)],
}
/** What anybody can see of it. A volume that is being emptied is not there any more. */
const seen = (store: Store): string => tree(store, "/m").concat(listed(store, "/")).join("\n")

test.each(Object.keys(CHANGES))("a Worker stopped at any step of %s", (name) => {
  const [prepare, change] = CHANGES[name]!
  const whole = fresh()
  const atFirst = whole.free()
  prepare(whole.next)
  const before = seen(whole.next)
  change(whole.next)
  const after = seen(whole.next)
  let old = 0
  let done = 0
  for (let at = 0; ; at++) {
    const { dead, next, free } = fresh()
    prepare(next)
    dead.stopAt = at
    try {
      change(dead)
      break
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
    }
    next.recover(DEAD)
    expect(check(next)).toEqual([])
    const now = seen(next)
    if (now === before) old++
    if (now === after) done++
    // A write makes its file first. Everything else is there whole or not at all.
    if (now !== before && now !== after && name !== "write into it") throw new Error(`step ${at}: neither old nor new\n${now}`)
    // Whoever comes next goes on with it, and nothing is lost.
    const volumes = new Volumes(next)
    volumes.unmount("/m")
    expect(volumes.mount("/m")).toBe(1)
    expect(listed(next, "/m")).toEqual([])
    expect(volumes.unmount("/m")).toBe(0)
    expect(listed(next, "/m")).toEqual(["old"])
    expect(check(next)).toEqual([])
    expect(free()).toEqual(atFirst)
  }
  expect(old).toBeGreaterThan(5)
  if (name !== "write into it") expect(done).toBeGreaterThan(0)
})

test("two Workers empty the same volume, and a third one has made a new one meanwhile", () => {
  let steps = Infinity
  for (let at = 0; at < steps; at++) {
    const { dead, next, free } = fresh()
    const atFirst = free()
    fillVolume(next)
    // Stopped after the mount point has its old name back, so that everything is still to be freed.
    dead.stopAt = Infinity
    const first = new Volumes(dead)
    const second = new Volumes(next)
    let begun = 0
    const inside = dead as unknown as { begin(): void }
    const begin = inside.begin.bind(dead)
    inside.begin = () => {
      if (begun++ === at + 2) {
        expect(second.mount("/m")).toBe(1)
        put(next, "/m/new", 5000)
        next.mkdir(ROOT_INO, "/m/d", 0o755)
        put(next, "/m/d/other", 5000)
      }
      begin()
    }
    expect(first.unmount("/m")).toBe(0)
    steps = begun
    expect(check(next)).toEqual([])
    if (begun <= at + 2) break
    expect(listed(next, "/m")).toEqual(["d", "new"])
    expect(second.unmount("/m")).toBe(0)
    expect(check(next)).toEqual([])
    expect(free()).toEqual(atFirst)
  }
  expect(steps).toBeGreaterThan(5)
})

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 256 }
function saved(file = new MemoryFile(), places = 0): { store: SharedStore; disk: SharedDisk; file: MemoryFile } {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file, places)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk, file }
}
test.each(["the log", "a tree"])("the disk keeps what a mount hides, and nothing of the mount, in %s", (where) => {
  const { store, disk, file } = saved()
  if (where === "a tree") disk.checkpointAt = 1
  const volumes = new Volumes(store)
  store.mkdir(ROOT_INO, "/d", 0o755)
  store.mkdir(ROOT_INO, "/d/m", 0o755)
  put(store, "/d/m/old", 5000)
  // Its name has not been saved yet, and is while something is mounted on it.
  expect(volumes.mount("/d/m")).toBe(1)
  put(store, "/d/m/new", 50_000)
  store.mkdir(ROOT_INO, "/d/m/sub", 0o755)
  store.symlink("old", ROOT_INO, "/d/m/sub/link")
  expect(store.rename(ROOT_INO, "/d", ROOT_INO, "/e")).toBe(0)
  put(store, "/other", 5000)
  for (let round = 0; round < 40; round++) {
    put(store, "/e/m/new", 5000 + round)
    put(store, "/other", 5000 + round, round)
    expect(store.sync()).toBe(0)
    disk.step()
    expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  }
  const again = saved(file.crashed(() => false))
  expect(tree(again.store, "/e").map((row) => row.split(" ").slice(0, 2).join(" "))).toEqual(["/e/m 3", "/e/m/old 4"])
  expect(check(again.store).concat(checkDisk(again.store, again.disk))).toEqual([])
  expect(volumes.unmount("/e/m")).toBe(0)
  expect(store.sync()).toBe(0)
  expect(tree(store, "")).toEqual(tree(saved(file.crashed(() => false)).store, ""))
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
})

test("a full disk does not stop a volume in memory, and a full volume does not stop the disk", () => {
  const { store, disk, file } = saved()
  const volumes = new Volumes(store)
  store.mkdir(ROOT_INO, "/m", 0o755)
  expect(volumes.mount("/m", { pages: 16 })).toBe(1)
  expect(store.sync()).toBe(0)
  file.isDiskFull = true
  for (let i = 0; i < 200 && put(store, `/f${i}`, 16 * PAGE) > 0; i++);
  expect(store.mkdir(ROOT_INO, "/more", 0o755)).toBe(-Errno.NOSPC)
  expect(put(store, "/m/a", 8 * PAGE)).toBe(8 * PAGE)
  expect(store.mkdir(ROOT_INO, "/m/d", 0o755)).toBe(0)
  file.isDiskFull = false
  expect(put(store, "/m/b", 9 * PAGE)).toBe(-Errno.NOSPC)
  // It finds out that there is room.
  expect(store.sync()).toBe(0)
  expect(put(store, "/after", 9 * PAGE)).toBe(9 * PAGE)
  expect(store.sync()).toBe(0)
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])
  // The disk Worker is gone, and what is only in memory goes on.
  loseDisk(store.w, store.at, DISK)
  expect(put(store, "/m/c", 2 * PAGE)).toBe(2 * PAGE)
  expect(listed(store, "/m")).toEqual(["a", "b", "c", "d"])
  expect(volumes.unmount("/m")).toBe(0)
})

/** Numbers of files in memory and on the disk are the same ones, so the tree has something for the number of such a file. */
test("a file with holes in a volume in memory stays empty when pages leave memory", () => {
  const { store } = saved()
  expect(new Volumes(store).mount((store.mkdir(ROOT_INO, "/m", 0o755), "/m"))).toBe(1)
  const names = Array.from({ length: 6 }, (_, i) => `${i}`)
  for (const name of names) put(store, `/secret${name}`, 20 * PAGE, 0xee)
  // Rows that files of the disk had before.
  for (const name of names) put(store, `/${name}`, PAGE)
  expect(store.sync()).toBe(0)
  for (const name of names) expect(store.unlink(ROOT_INO, `/${name}`)).toBe(0)
  expect(store.sync()).toBe(0)
  for (const name of names) {
    expect(put(store, `/m/${name}`, 20 * PAGE)).toBe(20 * PAGE)
    const handle = store.open(ROOT_INO, `/m/${name}`, NEW, 0o644)
    expect(store.truncate(handle, 0)).toBe(0)
    expect(store.write(handle, new Uint8Array(1), 20 * PAGE)).toBe(1)
    expect(store.truncate(handle, 12 * PAGE)).toBe(0)
    store.close(handle)
  }
  for (let i = 0; i < 40; i++) expect(put(store, `/f${i}`, 20 * PAGE, 0xee)).toBe(20 * PAGE)
  const into = new Uint8Array(12 * PAGE)
  for (const name of names) {
    const handle = store.open(ROOT_INO, `/m/${name}`, OpenFlag.READ, 0)
    expect(store.read(handle, into.fill(1), 0)).toBe(into.length)
    expect(into.findIndex((byte) => byte !== 0)).toBe(-1)
    store.close(handle)
  }
  expect(check(store)).toEqual([])
})

/** The same calls as for a store of its own, so what differs is a mistake of the mount. */
test.each([1, 2, 3, 4, 5, 6])("random calls in two volumes, seed %d", (seed) => {
  let state = seed * 7919
  const pick = (below: number): number => (state = (state * 48271) % 2147483647) % below
  const at = layoutOf(SIZES)
  const make = (): SharedStore => {
    const memory = new SharedArrayBuffer(at.bytes)
    SharedStore.format(memory, at, false)
    return new SharedStore(memory, at, 1)
  }
  const store = make()
  const alone = [make(), make()] as const
  const roots = ["/x", "/x/m"] as const
  store.mkdir(ROOT_INO, "/x", 0o755)
  store.mkdir(ROOT_INO, "/x/m", 0o755)
  const free = store.w[Head.PAGES_LEFT]!
  const volumes = new Volumes(store)
  expect(volumes.mount("/x/m", { pages: 128 })).toBe(1)
  const name = (): string => `/${"abcd"[pick(4)]}`
  const path = (): string => Array.from({ length: 1 + pick(3) }, name).join("")
  const CALLS: readonly ((s: Store, root: string, a: string, b: string, n: number) => number)[] = [
    (s, root, a) => s.mkdir(ROOT_INO, root + a, 0o755),
    (s, root, a) => s.mkdir(ROOT_INO, root + a, 0o755),
    (s, root, a, _, n) => put(s, root + a, n, n & 255),
    (s, root, a) => s.unlink(ROOT_INO, root + a),
    (s, root, a) => s.rmdir(ROOT_INO, root + a),
    (s, root, a, b) => s.rename(ROOT_INO, root + a, ROOT_INO, root + b),
    (s, root, a, b) => s.link(ROOT_INO, root + a, ROOT_INO, root + b),
    (s, root, a, b) => s.symlink(b.slice(1), ROOT_INO, root + a),
  ]
  for (let i = 0; i < 4000; i++) {
    const which = pick(2)
    const call = CALLS[pick(CALLS.length)]!
    const args = [path(), path(), pick(9000)] as const
    const got = call(store, roots[which]!, ...args)
    // In the first volume `m` is there too, and no call reaches it: no name here is called so.
    expect([i, got]).toEqual([i, call(alone[which]!, "", ...args)])
    if (i % 97 === 0) expect(store.rename(ROOT_INO, "/x/m", ROOT_INO, "/x/n")).toBe(-Errno.BUSY)
    if (i % 499 === 0) expect(check(store)).toEqual([])
  }
  const strip = (root: string): string[] => tree(store, root).filter((row) => root !== "/x" || !row.startsWith("/x/m")).map((row) => row.slice(root.length))
  expect(strip("/x")).toEqual(tree(alone[0], ""))
  expect(strip("/x/m")).toEqual(tree(alone[1], ""))
  expect(volumes.unmount("/x/m")).toBe(0)
  expect(listed(store, "/x/m")).toEqual([])
  expect(check(store)).toEqual([])
  expect(free - store.w[Head.PAGES_LEFT]!).toBe(alone[0].at.pages - 1 - alone[0].w[Head.PAGES_LEFT]!)
})
