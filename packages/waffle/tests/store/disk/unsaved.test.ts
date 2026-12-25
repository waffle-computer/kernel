/** What counts as lost when a store's memory goes right after a save. */
import { expect, test } from "bun:test"
import {
  Head,
  InodeField,
  isDirty,
  layoutOf,
  OpenFlag,
  ROOT_INO,
  type SharedStore,
} from "../../kernel/core.ts"
import { hasUnsaved } from "../../../store/disk/unsaved.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"

const SIZES = { inodes: 64, dentries: 128, handles: 16, pages: 64 }
const at = layoutOf(SIZES)
const ONE = new Uint8Array([1])

function put(store: SharedStore, path: string): number {
  const handle = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(store.write(handle, ONE, 0)).toBe(1)
  return handle
}
/** All of it is saved: `/kept`, and a file that is still open and was deleted. */
function saved() {
  const file = new MemoryFile()
  const { store } = mounted(file, SIZES)
  store.close(put(store, "/kept"))
  const nameless = put(store, "/gone")
  expect(store.unlink(ROOT_INO, "/gone")).toBe(0)
  expect(store.sync()).toBe(0)
  return { store, nameless, file }
}
type Later = (store: SharedStore, nameless: number) => unknown

test("nothing is unsaved right after a save", () => {
  expect(hasUnsaved({ w: saved().store.w, at })).toBe(false)
})
test.each<[string, Later]>([
  ["a new file", (store) => put(store, "/new")],
  ["contents", (store) => store.write(put(store, "/kept"), ONE, 1)],
  ["a mode", (store) => store.chmod(ROOT_INO, "/kept", 0o600)],
  ["another name", (store) => store.rename(ROOT_INO, "/kept", ROOT_INO, "/other")],
  ["a deletion", (store) => store.unlink(ROOT_INO, "/kept")],
  [
    "a mode, with a write to a deleted file after it,",
    (store, nameless) => store.chmod(ROOT_INO, "/kept", 0o600) || store.write(nameless, ONE, 1),
  ],
])("%s that came after the save is unsaved", (_, later) => {
  const { store, nameless } = saved()
  later(store, nameless)
  expect(hasUnsaved({ w: store.w, at })).toBe(true)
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
  expect(hasUnsaved({ w: store.w, at })).toBe(false)
})
test("what the disk has refused is unsaved, though it is in no list any more", () => {
  const { store, file } = saved()
  const { w } = store
  file.isDiskFull = true
  expect(store.chmod(ROOT_INO, "/kept", 0o600)).toBe(0)
  expect(store.sync()).toBeLessThan(0)
  expect(isDirty(w)).toBe(false)
  expect(hasUnsaved({ w, at })).toBe(true)
})
test("a list that is being changed just now holds nobody up, and counts as unsaved", () => {
  const { store, nameless } = saved()
  const { w } = store
  store.write(nameless, ONE, 1)
  const ino = w[Head.DIRTY_INODES]!
  w[at.inode + ino * InodeField.WORDS + InodeField.DIRTY] = ino
  expect(hasUnsaved({ w, at })).toBe(true)
})
