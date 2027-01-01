/** What counts as lost when a store's memory goes right after a save. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { Head, InodeField } from "../../../kernel/tables/store.ts"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { hasUnsaved, lastChange } from "../../../store/disk/unsaved.ts"
import { FailingFile, Unflushed } from "../failing-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 64, pages: 64 }
const ONE = new Uint8Array([1])

function put(store: Programs, path: string): number {
  const handle = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(store.write(handle, ONE, 0)).toBe(1)
  return handle
}
/** All of it is saved: `/kept`, and a file that is still open and was deleted. */
function saved(file = new MemoryFile()) {
  const { store, disk } = mounted(file, SIZES)
  store.close(put(store, "/kept"))
  const nameless = put(store, "/gone")
  expect(store.unlink("/gone")).toBe(0)
  expect(store.sync()).toBe(0)
  return { store, disk, nameless, file }
}
type Later = (store: Programs, nameless: number) => unknown

test("nothing is unsaved right after a save", () => {
  expect(hasUnsaved(saved().store)).toBe(false)
})
test.each<[string, Later]>([
  ["a new file", (store) => put(store, "/new")],
  ["contents", (store) => store.write(put(store, "/kept"), ONE, 1)],
  ["a mode", (store) => store.chmod("/kept", 0o600)],
  ["another name", (store) => store.rename("/kept", "/other")],
  ["a deletion", (store) => store.unlink("/kept")],
  [
    "a mode, with a write to a deleted file after it,",
    (store, nameless) => store.chmod("/kept", 0o600) || store.write(nameless, ONE, 1),
  ],
])("%s that came after the save is unsaved", (_, later) => {
  const { store, nameless } = saved()
  later(store, nameless)
  expect(hasUnsaved(store)).toBe(true)
})
test.each<[string, Later]>([
  ["is written to", (store, nameless) => store.write(nameless, ONE, 1)],
  ["is freed", (store, nameless) => store.close(nameless)],
  [
    "is written to and freed",
    (store, nameless) => store.write(nameless, ONE, 1) && store.close(nameless),
  ],
])("nothing is lost when a file that was deleted before the save %s after it", (_, later) => {
  const { store, nameless } = saved()
  later(store, nameless)
  expect(isDirty(store.w)).toBe(true)
  expect(hasUnsaved(store)).toBe(false)
})
test.each<[string, (store: Programs) => number]>([
  ["is removed", (store) => store.unlink("/kept")],
  ["is replaced by another one", (store) => store.rename("/other", "/kept")],
])(
  "somebody looks for what is unsaved, and in the middle of that the only changed file %s",
  (_, next) => {
    const { store } = saved()
    store.close(put(store, "/other"))
    expect(store.sync()).toBe(0)
    expect(store.chmod("/kept", 0o600)).toBe(0)
    const { w, at } = store
    let looks = 0
    // This is asked after the beginning of the list was read, and before anything in it is.
    const inTheMiddle = {
      ...at,
      get inodes(): number {
        if (looks++ === 0) expect(next(store)).toBe(0)
        return at.inodes
      },
    }
    expect(hasUnsaved({ w, at: inTheMiddle })).toBe(true)
    expect(looks).toBeGreaterThan(0)
  },
)
/**
 * What the words of a store say one moment after the other, while two saves come and go. Something is unsaved at each of them. The deleted
 * file is always the last that changes, so the list begins with the same file again and again.
 */
function momentsOfTwoSaves() {
  const { store, disk, nameless, file } = saved()
  const { w, at } = store
  for (const path of ["/first", "/second", "/third"]) store.close(put(store, path))
  expect(store.sync()).toBe(0)
  const moments: Int32Array[] = []
  const change = (path: string): void => {
    expect(store.chmod(path, 0o600)).toBe(0)
    expect(store.write(nameless, ONE, 0)).toBe(1)
  }
  const next = (path?: string): void => {
    moments.push(w.slice())
    if (path === undefined) return
    change(path)
    moments.push(w.slice())
  }
  /** Changes `early` once the save has taken everything, and `late` when it is about to say that it is over. */
  const saveWhile = (early?: string, late?: string): void => {
    const write = file.write.bind(file)
    file.write = (from, to) => {
      file.write = write
      expect(isDirty(w)).toBe(false)
      next(early)
      return write(from, to)
    }
    const add = Atomics.add.bind(Atomics)
    const addThen = (words: Int32Array, index: number, more: number): number => {
      const before = add(words, index, more)
      if (words.buffer !== w.buffer || index !== Head.COMMITS) return before
      spy.mockRestore()
      next(late)
      return before
    }
    const spy = spyOn(Atomics, "add").mockImplementation(addThen as typeof Atomics.add)
    expect(disk.commit()).toBe(0)
    moments.push(w.slice())
  }
  change("/first")
  saveWhile(undefined, "/second")
  expect(store.unlink("/second")).toBe(0)
  moments.push(w.slice())
  saveWhile("/third")
  return { moments, at }
}
/** What a look loads that goes through a list of two files, when nothing happens meanwhile. */
const LOADS = 11
/** All ways in which so many things can happen one after the other during a look. Each number says before which load one does. */
function* waysToHappen(count: number, from = 0): Generator<number[]> {
  if (count === 0) return yield []
  for (let load = from; load <= LOADS; load++)
    for (const later of waysToHappen(count - 1, load)) yield [load].concat(later)
}
test("something is always unsaved, and no look says otherwise, whenever saves begin and end in the middle of it", () => {
  const { moments, at } = momentsOfTwoSaves()
  expect(moments).toHaveLength(9)
  expect(moments.map((w) => hasUnsaved({ w, at }))).not.toContain(false)
  const w = moments[0]!.slice()
  const load = Atomics.load.bind(Atomics)
  let happens: readonly number[] = []
  let loads = 0
  let moment = 0
  const loadThen = (words: Int32Array, index: number): number => {
    if (words !== w) return load(words, index)
    while (happens[moment]! <= loads) moment++
    loads++
    return load(moments[moment]!, index)
  }
  using spy = spyOn(Atomics, "load").mockImplementation(loadThen as typeof Atomics.load)
  const missed: (readonly number[])[] = []
  for (happens of waysToHappen(moments.length - 1)) {
    loads = moment = 0
    if (!hasUnsaved({ w, at })) missed.push(happens)
    // It keeps all calls otherwise.
    spy.mockClear()
  }
  expect(missed).toEqual([])
})
test("what the disk has refused is unsaved, though it is in no list any more", () => {
  const { store, file } = saved()
  const { w, at } = store
  file.isDiskFull = true
  expect(store.chmod("/kept", 0o600)).toBe(0)
  expect(store.sync()).toBeLessThan(0)
  expect(isDirty(w)).toBe(false)
  expect(hasUnsaved({ w, at })).toBe(true)
})
test("what a failed flush was for counts as unsaved, though it is in no list any more, and may be there", () => {
  const file = new FailingFile()
  const { store } = saved(file)
  const { w, at } = store
  const look = () => {
    const { time, saved, mayBeThere } = lastChange({ w, at }, "tmp")
    return { hasUnsaved: hasUnsaved({ w, at }), isUnsaved: time > saved, mayBeThere }
  }
  expect(look()).toEqual({ hasUnsaved: false, isUnsaved: false, mayBeThere: false })
  expect(store.chmod("/kept", 0o600)).toBe(0)
  expect(look()).toEqual({ hasUnsaved: true, isUnsaved: true, mayBeThere: false })
  file.failSoon(Unflushed.THERE)
  expect(store.sync()).toBeLessThan(0)
  expect(isDirty(w)).toBe(false)
  expect(look()).toEqual({ hasUnsaved: true, isUnsaved: true, mayBeThere: true })
  // Nobody saves this any more.
  expect(store.unlink("/kept")).toBe(0)
  expect(look()).toEqual({ hasUnsaved: true, isUnsaved: true, mayBeThere: false })
})
test("what is in no commit yet when a flush fails can't be there", () => {
  const file = new FailingFile()
  const { store, disk } = saved(file)
  const { w, at } = store
  expect(store.chmod("/kept", 0o600)).toBe(0)
  disk.putDown()
  // Somebody has had the volume meanwhile, so a flush comes before the next commit.
  expect(disk.isStillMine()).toBe(true)
  file.failSoon(Unflushed.THERE)
  expect(store.sync()).toBeLessThan(0)
  expect(isDirty(w)).toBe(false)
  const { time, saved: known, mayBeThere } = lastChange({ w, at }, "tmp")
  expect([time > known, mayBeThere]).toEqual([true, false])
})
test("a list that is being changed just now holds nobody up, and counts as unsaved", () => {
  const { store, nameless } = saved()
  const { w, at } = store
  store.write(nameless, ONE, 1)
  const ino = w[Head.DIRTY_INODES]!
  w[at.inode + ino * InodeField.WORDS + InodeField.DIRTY] = ino
  expect(hasUnsaved({ w, at })).toBe(true)
})

test.each<[string, number]>([
  ["lastChange", 1],
  ["onlyBelow", 2],
])("a file loses its last name before %s checks its links during page exit", (_, visit) => {
  const { store } = saved()
  const handle = store.open("/kept", OpenFlag.READ, 0)
  expect(handle).toBeGreaterThanOrEqual(0)
  expect(store.chmod("/kept", 0o600)).toBe(0)
  const { w, at } = store
  const file = w[Head.DIRTY_INODES]
  let next = 0
  let visitingFile = false
  let visits = 0
  let removed = false
  // The loop reaches the file after its directory. onlyBelow asks for its row again after the first link check.
  const duringExit = {
    ...at,
    get inodes() {
      visitingFile = next++ === file
      return at.inodes
    },
    get inode() {
      if (visitingFile && ++visits === visit) removed = store.unlink("/kept") === 0
      return at.inode
    },
  }
  const { time, saved: onDisk } = lastChange({ w, at: duringExit }, "tmp")
  expect(removed).toBe(true)
  expect(time).toBeGreaterThan(onDisk)
  expect(store.close(handle)).toBe(0)
  expect(store.sync()).toBe(0)
  expect(hasUnsaved(store)).toBe(false)
})
