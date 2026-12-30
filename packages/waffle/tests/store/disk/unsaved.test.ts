/** What counts as lost when a store's memory goes right after a save. */
import { afterAll, expect, test } from "bun:test"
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
