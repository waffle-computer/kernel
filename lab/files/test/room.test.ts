import { expect, test } from "bun:test"
import { check } from "../src/shared/check.ts"
import { layoutOf } from "../src/shared/layout.ts"
import { SharedStore } from "../src/shared/shared-store.ts"
import { openVolume } from "../src/shared/volume.ts"
import { OpenFlag, ROOT_INO } from "../src/store.ts"
import { MemoryFile } from "./memory-file.ts"

test("creating and replacing files goes on when freed inodes and names wait for a commit", () => {
  const at = layoutOf({ inodes: 32, dentries: 64, handles: 16, pages: 64 })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, [new MemoryFile(), new MemoryFile()])
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  for (let i = 0; i < 2000; i++) {
    const h = store.open(ROOT_INO, "/new", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(h).toBeGreaterThan(0)
    expect(store.write(h, new Uint8Array(100).fill(i), 0)).toBe(100)
    expect(store.close(h)).toBe(0)
    expect(store.rename(ROOT_INO, "/new", ROOT_INO, `/kept-${i % 3}`)).toBe(0)
  }
  expect(check(store)).toEqual([])
  // Without a commit the table really is too small for this.
  expect(disk.commits).toBeGreaterThan(10)
})

test("a full inode table is still an error when nothing waits for a commit", () => {
  const at = layoutOf({ inodes: 32, dentries: 64, handles: 16, pages: 64 })
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const store = new SharedStore(memory, at, 1)
  let made = 0
  while (store.mkdir(ROOT_INO, `/d${made}`, 0o755) === 0) made++
  expect(made).toBe(30)
  expect(check(store)).toEqual([])
})
