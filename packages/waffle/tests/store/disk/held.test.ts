import { expect, test } from "bun:test"
import {
  check,
  checkDisk,
  Head,
  LossState,
  OpenFlag,
  PAGE,
  ROOT_INO,
  type SharedStore,
  StoreErrno as Errno,
  type StoreSizes as Sizes,
} from "../../kernel/core.ts"
import { APART } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted, type Mounted as Opened } from "../mounted.ts"
import { isContents, Recorder, type Write } from "../recorder.ts"

/** Blocks that a commit gave up are written over only when the commits that name them cannot be the last ones left any more. */

const SIZES: Sizes = { inodes: 256, dentries: 512, handles: 32, pages: 1024 }
const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const volume = (file: MemoryFile, sizes = SIZES): Opened => mounted(file, sizes)
/** 0, or why not all of it could be written. */
function put(store: SharedStore, path: string, value: number, pages = 1): number {
  const h = store.open(ROOT_INO, path, NEW, 0o644)
  if (h < 0) return h
  const bytes = new Uint8Array(pages * PAGE).fill(value)
  const wrote = store.write(h, bytes, 0)
  store.close(h)
  return wrote === bytes.length ? 0 : Math.min(wrote, -Errno.NOSPC)
}
function save(store: SharedStore, path: string, value: number, pages = 1): void {
  expect([put(store, path, value, pages), store.sync()]).toEqual([0, 0])
}
/** What a file is filled with, or the error. */
function look(store: SharedStore, path: string, pages = 1): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return h
  const into = new Uint8Array(pages * PAGE)
  const n = store.read(h, into, 0)
  store.close(h)
  if (n < 0) return n
  return n === into.length && into.every((byte) => byte === into[0]) ? into[0]! : NaN
}
const allRight = ({ store, disk }: Opened): void =>
  expect(check(store).concat(checkDisk(store, disk))).toEqual([])

test("a commit stays whole when of all writes since only the contents of the last ones have arrived", () => {
  const file = new Recorder()
  const first = volume(file)
  save(first.store, "/changed", 1)
  put(first.store, "/old", 2)
  save(first.store, "/changed", 3)
  // Each tab writes the last commit once more and flushes it, and leaves.
  for (let tab = 0; tab < 3; tab++) volume(file).disk.save()
  const { store } = volume(file)
  const saved = file.steps.length - 1
  save(store, "/changed", 4)
  save(store, "/changed", 5)
  save(store, "/changed", 6)
  const after = volume(file.after((step, write) => step < saved || isContents(write)))
  expect([look(after.store, "/old"), look(after.store, "/changed")]).toEqual([2, 3])
  allRight(after)
})

const FILES = [0, 1, 2]
/** Writes the same few files again and again, now and then with a new tree, a deleted file, or a new mount. Notes the state after so many flushes. */
function busy(seed: number): { file: Recorder; states: number[][][] } {
  const file = new Recorder()
  let opened = volume(file)
  let left = seed
  const draw = (below: number): number => {
    left = (Math.imul(left, 1103515245) + 12345) >>> 0
    return (left >>> 16) % below
  }
  const state = (): number[] => FILES.map((i) => look(opened.store, `/f${i}`))
  const states = [[state()]]
  const note = (): void => {
    const now = state()
    const before = states.at(-1)!
    // Any of the flushes since the last look can be the one that has saved the change.
    while (states.length < file.steps.length - 1) states.push(before.concat([now]))
    states[file.steps.length - 1] = [now]
  }
  note()
  for (let i = 1; i <= 16; i++) {
    const path = `/f${draw(FILES.length)}`
    if (draw(5) === 0) opened.store.unlink(ROOT_INO, path)
    else put(opened.store, path, i)
    expect(opened.store.sync()).toBe(0)
    note()
    opened.disk.checkpointAt = draw(3) === 0 ? 0 : 1 << 30
    for (let steps = draw(6); steps > 0 && opened.disk.step(); steps--) note()
    // A new mount looks for room from the start of the file on, and so comes to what was given up last.
    if (draw(3) === 0) opened = volume(file)
    if (draw(6) === 0) opened.disk.save()
    note()
  }
  return { file, states }
}

test.each([1, 2, 3, 4, 5, 6])(
  "whichever of the last flushes are missing, the volume is as one of the last commits left it, seed %i",
  (seed) => {
    const { file, states } = busy(seed)
    const isFullOf = (write: Write, value: number): boolean =>
      isContents(write) && write.bytes.every((byte) => byte === value)
    for (let last = 1; last < file.steps.length; last++) {
      const possible = states.slice(Math.max(0, last - APART), last + 2).flat()
      for (let missing = 1; missing < 1 << Math.min(APART + 1, last); missing++) {
        const isMissing = (step: number): boolean =>
          step > last || (last - step <= APART && (missing & (1 << (last - step))) !== 0)
        // Either nothing of those has arrived, or only their contents, which may lie where something else was.
        for (const hasContents of [false, true]) {
          const arrives = (step: number, write: Write): boolean =>
            !isMissing(step) || (hasContents && step <= last && isContents(write))
          const after = volume(file.after(arrives))
          const found = FILES.map((i) => look(after.store, `/f${i}`))
          // Contents that did not arrive are an error, also when a tree that did names them. Those that did must be there.
          const isLost = (value: number): boolean =>
            value > 0 &&
            !file.steps.some((writes, step) =>
              writes.some((write) => arrives(step, write) && isFullOf(write, value)),
            )
          const fits = possible.some((state) =>
            state.every(
              (value, i) => found[i] === value || (found[i] === -Errno.IO && isLost(value)),
            ),
          )
          expect(
            fits
              ? ""
              : `${found} with ${missing.toString(2)} missing before ${last}, ${hasContents}: ${JSON.stringify(possible)}`,
          ).toBe("")
        }
      }
    }
  },
  60_000,
)

const MIB = SEGMENT / PAGE
/** A volume that may have so many MiB, filled with files of 1 MiB until nothing more is taken. */
function full(mib: number): Opened & { file: MemoryFile; made: number } {
  const file = new MemoryFile()
  file.limit = mib * SEGMENT
  const opened = volume(file)
  let made = 0
  while (put(opened.store, `/f${made}`, made + 1, MIB) === 0) made++
  opened.store.unlink(ROOT_INO, `/f${made}`)
  expect(opened.store.sync()).toBe(0)
  return { ...opened, file, made }
}
/** What must fit before a full disk takes anything: all pages in memory, and a file. */
const ENOUGH = SIZES.pages / MIB + 1

test("on a full disk, what is deleted gives room to the very next call", () => {
  const { store, disk, file, made } = full(24)
  expect(made).toBeGreaterThan(2 * ENOUGH)
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < ENOUGH; i++) expect(store.unlink(ROOT_INO, `/f${i}`)).toBe(0)
    for (let i = 0; i < ENOUGH; i++) expect(put(store, `/f${i}`, i + 1, MIB)).toBe(0)
    expect(store.sync()).toBe(0)
    allRight({ store, disk })
  }
  const after = volume(file)
  expect(Array.from({ length: made }, (_, i) => look(after.store, `/f${i}`, MIB))).toEqual(
    Array.from({ length: made }, (_, i) => i + 1),
  )
})

test("the same when it is so much that the disk does not wait for a program to ask", () => {
  const { store, disk, made } = full(100)
  for (let i = 1; i < made; i++) expect(store.unlink(ROOT_INO, `/f${i}`)).toBe(0)
  expect(put(store, "/next", 7, MIB)).toBe(0)
  expect(store.sync()).toBe(0)
  allRight({ store, disk })
})

test("nothing is refused for lack of room while blocks are held back", () => {
  const { store, disk } = full(24)
  let refused = 0
  for (let i = 0; i < 400; i++) {
    const path = `/f${i % 7}`
    if (i % 3 === 0) store.unlink(ROOT_INO, path)
    const errno = put(store, path, 1, 1 + (i % 5) * 64)
    if (errno === 0) continue
    refused++
    expect([errno, disk.volume.held.count]).toEqual([-Errno.NOSPC, 0])
  }
  expect(refused).toBeGreaterThan(0)
  expect(store.sync()).toBe(0)
  allRight({ store, disk })
})

test("a volume that was full and is opened again has the room of what was deleted last", () => {
  const { store, file } = full(24)
  for (let i = 0; i < ENOUGH; i++) store.unlink(ROOT_INO, `/f${i}`)
  expect(store.sync()).toBe(0)
  const next = volume(file)
  for (let i = 0; i < ENOUGH - 1; i++) expect(put(next.store, `/g${i}`, i + 1, MIB)).toBe(0)
  expect(next.store.sync()).toBe(0)
  allRight(next)
})

test("a file that is written and deleted again and again leaves no more than a few of it behind", () => {
  const file = new MemoryFile()
  const { store, disk } = volume(file, { ...SIZES, pages: 8 * MIB })
  let most = 0
  for (let round = 0; round < 12; round++) {
    // 24 MiB, more than memory has room for.
    for (let part = 0; part < 6; part++)
      expect(put(store, `/large${part}`, round + 1, 4 * MIB)).toBe(0)
    if (round % 2 === 0) expect(store.sync()).toBe(0)
    for (let part = 0; part < 6; part++) store.unlink(ROOT_INO, `/large${part}`)
    expect(store.sync()).toBe(0)
    most = Math.max(most, disk.volume.held.count)
  }
  expect(most).toBeGreaterThan(0)
  expect(most).toBeLessThanOrEqual(64 * MIB)
  expect(file.getSize()).toBeLessThan(140 * SEGMENT)
  allRight({ store, disk })
}, 60_000)

test("blocks that were free, because the file has been made shorter since, are no reason to make it longer", () => {
  const file = new MemoryFile()
  const { store, disk } = volume(file)
  for (let i = 0; i < 30; i++) save(store, `/f${i}`, 1, MIB)
  for (let i = 0; i < 30; i++) store.unlink(ROOT_INO, `/f${i}`)
  expect(store.sync()).toBe(0)
  const long = file.getSize()
  // Each time the file is open again, there is a flush and no new commit.
  for (let i = 0; i <= APART; i++) {
    expect(disk.isStillMine()).toBe(true)
    disk.save()
  }
  const short = file.getSize()
  expect(short).toBeLessThan(long)
  file.limit = short
  const next = volume(file)
  allRight(next)
  save(next.store, "/g", 2, MIB)
  allRight(next)
})

test("when more flushes are missing than blocks are held back for, the page is told of the commit that has to go", () => {
  const file = new Recorder()
  const { store } = volume(file)
  save(store, "/a", 1)
  put(store, "/old", 2)
  save(store, "/a", 3)
  const saved = file.steps.length - 1
  for (let i = 0; i < 3 * APART; i++) save(store, "/a", 10 + i)
  // The last commit's log has arrived too, or a root record that was written after that commit.
  const after = volume(
    file.after(
      (step, write) => step < saved || isContents(write) || step === file.steps.length - 2,
    ),
  )
  expect(Atomics.load(after.store.w, Head.LOSS)).toBe(LossState.FOUND)
  allRight(after)
})
