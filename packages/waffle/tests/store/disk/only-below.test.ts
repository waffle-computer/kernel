/** Which files nobody has any more once a folder of the top directory is gone. */
import { expect, test } from "bun:test"
import {
  InodeField,
  newStat,
  OpenFlag,
  ROOT_INO,
  type SharedStore,
  type StoreSizes,
} from "../../kernel/core.ts"
import { onlyBelow } from "../../../store/disk/only-below.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"

const SIZES: StoreSizes = { inodes: 256, dentries: 512, handles: 16, pages: 128 }
function storeWith(folders: readonly string[], files: readonly string[]): SharedStore {
  const { store } = mounted(new MemoryFile(), SIZES)
  for (const path of folders) expect(store.mkdir(ROOT_INO, path, 0o755)).toBeGreaterThanOrEqual(0)
  for (const path of files) store.close(store.open(ROOT_INO, path, OpenFlag.CREAT, 0o644))
  return store
}
function inoOf(store: SharedStore, path: string): number {
  const stat = newStat()
  expect(store.stat(ROOT_INO, path, false, stat)).toBe(0)
  return stat.ino
}

test("it is that folder and all in it, but no file that has another name elsewhere", () => {
  const files = ["/tmp/file", "/tmp/in/file", "/tmp/shared", "/a/file", "/a/tmp/file", "/tmpx/file"]
  const store = storeWith(["/tmp", "/tmp/in", "/tmp/in/empty", "/a", "/a/tmp", "/tmpx"], files)
  expect(store.link(ROOT_INO, "/tmp/shared", ROOT_INO, "/a/shared")).toBe(0)
  expect(store.link(ROOT_INO, "/tmp/file", ROOT_INO, "/tmp/in/again")).toBe(0)
  expect(store.symlink("/a", ROOT_INO, "/tmp/link")).toBe(0)
  const isGone = onlyBelow(store, "tmp")
  const gone = ["/tmp", "/tmp/in", "/tmp/in/empty", "/tmp/file", "/tmp/in/file", "/tmp/link"]
  const kept = ["/", "/tmp/shared", "/a", "/a/file", "/a/tmp", "/a/tmp/file", "/tmpx", "/tmpx/file"]
  expect(gone.filter((path) => !isGone(inoOf(store, path)))).toEqual([])
  expect(kept.filter((path) => isGone(inoOf(store, path)))).toEqual([])
})
test("without such a folder it is nothing", () => {
  const store = storeWith(["/a"], ["/a/file"])
  const isGone = onlyBelow(store, "tmp")
  expect(["/", "/a", "/a/file"].filter((path) => isGone(inoOf(store, path)))).toEqual([])
})
test("folders that somebody moves meanwhile may look like a circle, and that ends too", () => {
  const store = storeWith(["/a", "/a/in"], ["/a/in/file"])
  const [outer, inner] = [inoOf(store, "/a"), inoOf(store, "/a/in")]
  const file = inoOf(store, "/a/in/file")
  store.w[store.at.inode + outer * InodeField.WORDS + InodeField.PARENT] = inner
  const isGone = onlyBelow(store, "tmp")
  expect([outer, inner, file].filter(isGone)).toEqual([])
})
