/** The time by which a page says what its last change was, and the volume whether it has that. */
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { Head } from "../../../kernel/tables/store.ts"
import { newStat, OpenFlag, ROOT_INO, Time } from "../../../kernel/tables/files.ts"
import { Making } from "../../../kernel/core/making.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import type { Emptied } from "../../../store/disk/emptied.ts"
import { hasUnsaved, lastChange } from "../../../store/disk/unsaved.ts"
import { nsAt } from "../../../store/time.ts"
import { MemoryFile } from "../memory-file.ts"
import { looksWith, type Mounted, mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const SIZES: Sizes = { inodes: 256, pages: 128 }
const NOON = Date.UTC(2026, 11, 25, 12)
const DAY_MS = 86_400_000
const ONE = new Uint8Array([1])
/** A volume that nobody saves. */
const MEMORY = { kind: Making.MOUNT, path: "/m", mode: 0o755, pages: 32 }
/** Each visit begins without what is in there, and says so in memory only. */
const EMPTIED: Emptied = { name: "tmp", mode: 0o1777, owner: 1000 }
afterEach(() => void setSystemTime())

const wordsOf = ({ store }: Mounted) => ({ w: store.w, at: store.at })
const inMemory = (tab: Mounted): bigint => lastChange(wordsOf(tab), EMPTIED.name).time
const savedIn = (tab: Mounted): bigint => lastChange(wordsOf(tab), EMPTIED.name).saved
const onceSaved = (tab: Mounted): bigint => lastChange(wordsOf(tab), EMPTIED.name).onceSaved
const isUnsaved = (tab: Mounted): boolean => inMemory(tab) > savedIn(tab)
const onDisk = ({ disk }: Mounted): bigint => nsAt(disk.index.latest, 0)
/** As a page finds it that opens the volume now. */
const look = looksWith(SIZES, EMPTIED)
const foundIn = (file: MemoryFile): bigint => look(new MemoryFile(file)).latest

function put(store: Programs, path: string, at = 0): number {
  const handle = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (handle < 0) return handle
  const taken = store.write(handle, ONE, at)
  store.close(handle)
  return taken
}
function onOpen(store: Programs, path: string, act: (handle: number) => number): number {
  const handle = store.open(path, OpenFlag.WRITE, 0)
  if (handle < 0) return handle
  const answer = act(handle)
  store.close(handle)
  return answer
}
type Change = (store: Programs, path: string, other: string) => number
const CHANGES: Readonly<Record<string, Change>> = {
  "a write": (store, path) => put(store, path),
  "a longer file": (store, path) => put(store, path, 5000),
  "a cut": (store, path) => onOpen(store, path, (handle) => store.truncate(handle, 1)),
  "times that a program sets": (store, path) =>
    onOpen(store, path, (handle) => store.utimes(handle, 5n, 2n ** 62n)),
  "a mode": (store, path) => store.chmod(path, 0o600),
  "an owner": (store, path) => store.chown(path, 7, 7),
  "a directory": (store, path) => store.mkdir(path, 0o755),
  "a second name": (store, path, other) => store.link(path, other),
  "a link": (store, path, other) => store.symlink(path, other),
  "another name": (store, path, other) => store.rename(path, other),
  "a deletion": (store, path) => store.unlink(path),
  "a deleted directory": (store, path) => store.rmdir(path),
}

/** Two directories with a file in each, an empty one, and a volume in memory at `/m`. All of it is saved. */
function saved(file = new MemoryFile()): Mounted & { readonly file: MemoryFile } {
  const tab = mounted(file, SIZES)
  const { store } = tab
  for (const path of ["/a", "/b", "/a/empty", "/m", "/tmp"]) store.mkdir(path, 0o755)
  put(store, "/a/file")
  put(store, "/b/file")
  put(store, "/tmp/file")
  expect(store.sync()).toBe(0)
  expect(store.make(MEMORY)).toBe(0)
  return { ...tab, file }
}
test("emptying /tmp before the first save cannot hide later changes when the clock goes back", () => {
  setSystemTime(NOON)
  const { file } = saved()
  const before = foundIn(file)
  setSystemTime(NOON + DAY_MS)
  const tab = mounted(file, SIZES, EMPTIED)
  expect(tab.disk.step()).toBe(true)
  expect(foundIn(file)).toBe(before)
  expect(savedIn(tab)).toBeGreaterThan(before)
  setSystemTime(NOON)
  expect(put(tab.store, "/later")).toBe(ONE.length)
  expect(isUnsaved(tab)).toBe(true)
})

/** Nothing is missing on the disk, neither for this page nor for the next one. */
function expectSaved(tab: Mounted, file: MemoryFile): void {
  expect(isUnsaved(tab)).toBe(false)
  expect(savedIn(tab)).toBe(foundIn(file))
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

test.each<[string, (store: Programs) => unknown]>([
  ["what is only in memory", (store) => put(store, "/m/file")],
  ["a call that fails", (store) => store.mkdir("/a", 0o755)],
  ["a deletion that fails", (store) => store.rmdir("/a")],
  ["a read", (store) => store.close(store.open("/a/file", OpenFlag.READ, 0))],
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
  expect(store.unlink("/a/file")).toBe(0)
  expect(store.sync()).toBeLessThan(0)
  expect(inMemory(tab)).toBeGreaterThan(foundIn(file))
  expect(isUnsaved(tab)).toBe(true)
  file.isDiskFull = false
  expect(store.sync()).toBe(0)
  expectSaved(tab, file)
})
test.each([true, false])(
  "a disk that refuses what is only in `/tmp` still has all the rest. It has saved something from there before: %p",
  (hasSaved) => {
    const tab = saved()
    const { store, file } = tab
    expect(store.unlink("/a/file")).toBe(0)
    expect(store.sync()).toBe(0)
    if (hasSaved) put(store, "/tmp/saved")
    expect(store.sync()).toBe(0)
    put(store, "/tmp/more")
    file.isDiskFull = true
    expect(store.sync()).toBeLessThan(0)
    expect(hasUnsaved(wordsOf(tab))).toBe(true)
    expect(isUnsaved(tab)).toBe(false)
    expect(store.unlink("/b/file")).toBe(0)
    expect(isUnsaved(tab)).toBe(true)
    expect(store.sync()).toBeLessThan(0)
    expect(isUnsaved(tab)).toBe(true)
  },
)

/** Its handle ends in the next flush. What was written stays, because the system has it. */
class EndingFile extends MemoryFile {
  isEnding = false
  override flush(): void {
    if (!this.isEnding) return super.flush()
    this.isEnding = false
    throw new HandleLost("ended")
  }
}
test("a commit is saved once it is flushed again, after the file has ended in its flush", () => {
  const file = new EndingFile()
  const tab = saved(file)
  const { store, disk } = tab
  put(store, "/a/more")
  file.isEnding = true
  store.sync()
  expect([file.isEnding, isUnsaved(tab)]).toEqual([false, true])
  expect(disk.isStillMine()).toBe(true)
  // Nothing has changed since, so there is no other commit.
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
function latestOf(store: Programs): bigint {
  const stat = newStat()
  const times = OWN.map((path) =>
    store.stat(path, false, stat) < 0 ? 0n : nsAt(stat.times, Time.CHANGED),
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
  let latest = latestOf(tab.store)
  let isChanged = false
  let hasWritten = true
  for (let step = 0; step < 300; step++) {
    now += [0, 0, 1, 40, DAY_MS, -DAY_MS, -3][random(7)]!
    setSystemTime(now)
    const { w } = tab.store
    const [before, changes] = [latest, w[Head.CHANGES]!]
    if (random(8) === 0) tab.store.mkdir("/tmp/d", 0o755)
    CHANGES[names[random(names.length)]!]!(tab.store, path(), path())
    latest = latestOf(tab.store)
    expect(inMemory(tab)).toBe(latest)
    isChanged ||= latest !== before
    hasWritten ||= w[Head.CHANGES] !== changes
    // Each later than all that the disk has, or the page would think that it is there.
    if (isChanged) {
      expect(inMemory(tab)).toBeGreaterThan(found)
      expect(isUnsaved(tab)).toBe(true)
    }
    if (random(4) === 0) {
      const expected = onceSaved(tab)
      expect(tab.store.sync()).toBe(0)
      // A visit that has changed nothing writes nothing, so the file doesn't have the time at which it has emptied `/tmp`.
      if (hasWritten) expectSaved(tab, file)
      found = hasWritten ? expected : found
      expect(foundIn(file)).toBe(found)
      isChanged = false
    }
    if (random(20) !== 0) continue
    // Another visit. What wasn't saved is gone.
    file = new MemoryFile(file)
    tab = mounted(file, SIZES, EMPTIED)
    expect(savedIn(tab)).toBe(foundIn(file))
    tab.disk.loader.names(ROOT_INO)
    expect(tab.store.make(MEMORY)).toBe(0)
    latest = latestOf(tab.store)
    isChanged = hasWritten = false
  }
})
