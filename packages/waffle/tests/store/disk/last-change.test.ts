/** The time by which a page says what its last change was, and the volume whether it has that. */
import { afterEach, expect, setSystemTime, test } from "bun:test"
import {
  Head,
  newStat,
  OpenFlag,
  ROOT_INO,
  type SharedStore,
  type StoreSizes,
  Time,
  Volumes,
} from "../../kernel/core.ts"
import type { Emptied } from "../../../store/disk/emptied.ts"
import { lastChange } from "../../../store/disk/unsaved.ts"
import { nsAt } from "../../../store/time.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"

const SIZES: StoreSizes = { inodes: 256, dentries: 512, handles: 16, pages: 128 }
const NOON = Date.UTC(2026, 11, 25, 12)
const DAY_MS = 86_400_000
const ONE = new Uint8Array([1])
/** Each visit begins without what is in there, and says so in memory only. */
const EMPTIED: Emptied = { name: "tmp", mode: 0o1777, owner: 1000 }
afterEach(() => void setSystemTime())

const wordsOf = ({ store }: Mounted) => ({ w: store.w, at: store.at })
const inMemory = (tab: Mounted): bigint => lastChange(wordsOf(tab), EMPTIED.name).time
const onDisk = ({ disk }: Mounted): bigint => nsAt(disk.index.latest, 0)
/** As a page finds it that opens the volume now. */
const foundIn = (file: MemoryFile): bigint =>
  mounted(new MemoryFile(file), SIZES, EMPTIED).disk.volume.latest

function put(store: SharedStore, path: string, at = 0): number {
  const handle = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (handle < 0) return handle
  const taken = store.write(handle, ONE, at)
  store.close(handle)
  return taken
}
function onOpen(store: SharedStore, path: string, act: (handle: number) => number): number {
  const handle = store.open(ROOT_INO, path, OpenFlag.WRITE, 0)
  if (handle < 0) return handle
  const answer = act(handle)
  store.close(handle)
  return answer
}
type Change = (store: SharedStore, path: string, other: string) => number
const CHANGES: Readonly<Record<string, Change>> = {
  "a write": (store, path) => put(store, path),
  "a longer file": (store, path) => put(store, path, 5000),
  "a cut": (store, path) => onOpen(store, path, (handle) => store.truncate(handle, 1)),
  "times that a program sets": (store, path) =>
    onOpen(store, path, (handle) => store.utimes(handle, 5n, 2n ** 62n)),
  "a mode": (store, path) => store.chmod(ROOT_INO, path, 0o600),
  "an owner": (store, path) => store.chown(ROOT_INO, path, 7, 7),
  "a directory": (store, path) => store.mkdir(ROOT_INO, path, 0o755),
  "a second name": (store, path, other) => store.link(ROOT_INO, path, ROOT_INO, other),
  "a link": (store, path, other) => store.symlink(path, ROOT_INO, other),
  "another name": (store, path, other) => store.rename(ROOT_INO, path, ROOT_INO, other),
  "a deletion": (store, path) => store.unlink(ROOT_INO, path),
  "a deleted directory": (store, path) => store.rmdir(ROOT_INO, path),
}

/** Two directories with a file in each, an empty one, and a volume in memory at `/m`. All of it is saved. */
function saved(file = new MemoryFile()): Mounted & { readonly file: MemoryFile } {
  const tab = mounted(file, SIZES)
  const { store } = tab
  for (const path of ["/a", "/b", "/a/empty", "/m", "/tmp"]) store.mkdir(ROOT_INO, path, 0o755)
  put(store, "/a/file")
  put(store, "/b/file")
  put(store, "/tmp/file")
  expect(store.sync()).toBe(0)
  expect(new Volumes(store).mount("/m")).toBeGreaterThan(0)
  return { ...tab, file }
}
/** Nothing is missing on the disk, neither for this page nor for the next one. */
function expectSaved(tab: Mounted, file: MemoryFile): void {
  expect(lastChange(wordsOf(tab), EMPTIED.name).isUnsaved).toBe(false)
  expect(onDisk(tab)).toBeGreaterThanOrEqual(inMemory(tab))
  expect(foundIn(file)).toBe(onDisk(tab))
}

const TARGETS: Readonly<Record<string, readonly [string, string]>> = {
  "a longer file": ["/a/file", ""],
  "a directory": ["/a/new", ""],
  "a second name": ["/a/file", "/b/new"],
  "a link": ["/a/file", "/b/new"],
  "another name": ["/a/file", "/b/new"],
  "a deleted directory": ["/a/empty", ""],
}
const CLOCKS = { "goes on": 1000, "stands still": 0, "was set back by a day": -DAY_MS } as const

test.each(
  Object.keys(CHANGES).flatMap((name) =>
    Object.entries(CLOCKS).map(([clock, passed]) => ({ name, clock, passed })),
  ),
)(
  "$name is later than all before it, and the disk has it only once it is saved. The clock $clock",
  ({ name, passed }) => {
    setSystemTime(NOON)
    const tab = saved()
    expectSaved(tab, tab.file)
    const before = foundIn(tab.file)
    setSystemTime(NOON + passed)
    const [path, other] = TARGETS[name] ?? ["/a/file", ""]
    expect(CHANGES[name]!(tab.store, path, other)).toBeGreaterThanOrEqual(0)
    expect(inMemory(tab)).toBeGreaterThan(before)
    expect(foundIn(tab.file)).toBe(before)
    expect(tab.store.sync()).toBe(0)
    expectSaved(tab, tab.file)
    expect(foundIn(tab.file)).toBeGreaterThan(before)
  },
)

test.each<[string, (store: SharedStore) => unknown]>([
  ["what is only in memory", (store) => put(store, "/m/file")],
  ["a call that fails", (store) => store.mkdir(ROOT_INO, "/a", 0o755)],
  ["a deletion that fails", (store) => store.rmdir(ROOT_INO, "/a")],
  ["a read", (store) => store.close(store.open(ROOT_INO, "/a/file", OpenFlag.READ, 0))],
])("%s is no change of the volume", (_, act) => {
  const tab = saved()
  const before = inMemory(tab)
  act(tab.store)
  expect(inMemory(tab)).toBe(before)
})

test("a change that the disk has refused is not on it, though it is in no list any more", () => {
  const tab = saved()
  const { store, file } = tab
  file.isDiskFull = true
  expect(store.unlink(ROOT_INO, "/a/file")).toBe(0)
  expect(store.sync()).toBeLessThan(0)
  expect(inMemory(tab)).toBeGreaterThan(foundIn(file))
  expect(lastChange(wordsOf(tab), EMPTIED.name).isUnsaved).toBe(true)
  file.isDiskFull = false
  expect(store.sync()).toBe(0)
  expectSaved(tab, file)
})

function randomFrom(seed: number): (end: number) => number {
  let state = seed
  return (end) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 8) % end
  }
}
const PATHS = [
  "/a/file",
  "/a/x",
  "/b/file",
  "/b/y",
  "/a/empty",
  "/b/d",
  "/m/file",
  "/m/z",
  "/tmp/x",
  "/tmp/y",
  "/tmp/d/z",
]
const OWN = ["/", "/a", "/b"].concat(PATHS.filter((path) => !/^\/(m|tmp)\//.test(path)))
/** The same as `lastChange` says, found by asking for each path that is not in `/tmp`. */
function latestOf(store: SharedStore): bigint {
  const stat = newStat()
  const times = OWN.map((path) =>
    store.stat(ROOT_INO, path, false, stat) < 0 ? 0n : nsAt(stat.times, Time.CHANGED),
  )
  return times.reduce((latest, time) => (time > latest ? time : latest))
}

/** Several visits, each with changes and saves in any order. The clock is set forward and back, also between two visits. */
test.each(Array.from({ length: 20 }, (_, i) => i + 1))("a history, seed %p", (seed) => {
  const random = randomFrom(seed)
  const names = Object.keys(CHANGES)
  const path = (): string => PATHS[random(PATHS.length)]!
  let now = NOON
  let { file, ...tab }: Mounted & { readonly file: MemoryFile } = saved()
  let found = foundIn(file)
  let isChanged = false
  let hasWritten = true
  for (let step = 0; step < 300; step++) {
    now += [0, 0, 1, 40, DAY_MS, -DAY_MS, -3][random(7)]!
    setSystemTime(now)
    const { w } = tab.store
    const [before, changes] = [latestOf(tab.store), w[Head.CHANGES]!]
    if (random(8) === 0) tab.store.mkdir(ROOT_INO, "/tmp/d", 0o755)
    CHANGES[names[random(names.length)]!]!(tab.store, path(), path())
    const latest = latestOf(tab.store)
    expect(inMemory(tab)).toBe(latest)
    isChanged ||= latest !== before
    hasWritten ||= w[Head.CHANGES] !== changes
    // Each later than all that the disk has, or the page would think that it is there.
    if (isChanged) {
      expect(inMemory(tab)).toBeGreaterThan(found)
      expect(lastChange(wordsOf(tab), EMPTIED.name).isUnsaved).toBe(true)
    }
    if (random(4) === 0) {
      expect(tab.store.sync()).toBe(0)
      // A visit that has changed nothing writes nothing, so the file doesn't have the time at which it has emptied `/tmp`.
      if (hasWritten) expectSaved(tab, file)
      else expect(foundIn(file)).toBe(found)
      found = foundIn(file)
      isChanged = false
    }
    if (random(20) !== 0) continue
    // Another visit. What wasn't saved is gone.
    file = new MemoryFile(file)
    tab = mounted(file, SIZES, EMPTIED)
    tab.disk.loader.names(ROOT_INO)
    expect(new Volumes(tab.store).mount("/m")).toBeGreaterThan(0)
    isChanged = hasWritten = false
  }
})
