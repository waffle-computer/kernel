import { afterAll, expect, test } from "bun:test"
import { Errno, newStat, OpenFlag } from "../../../kernel/tables/files.ts"
import { Head, LAST_FILE, PAGE } from "../../../kernel/tables/store.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { NUMBERS_LEFT_OUT } from "../../../store/disk/segment-log.ts"
import { checksum } from "../../../store/log/checksum.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { isContents, isLog, Recorder } from "../recorder.ts"
import { expectPages, expectRemoved, expectSync, putPages } from "./checked.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 128, pages: 128 }
const CREATE = OpenFlag.CREAT | OpenFlag.WRITE
const EXHAUSTED = LAST_FILE + 1

function restart(file: MemoryFile) {
  const saved = file.crashed(() => false)
  return mounted(saved, SIZES).store
}

/** The missing commit and the next one both have numbers within one skip of the end. */
function afterGap(): MemoryFile {
  const file = new Recorder()
  const { store } = mounted(file, SIZES)
  for (let i = 1; i <= 4; i++) putPages(store, `/k${i}`, i)
  expectSync(store)
  store.w[Head.NEXT_FILE] = LAST_FILE - NUMBERS_LEFT_OUT + 10
  putPages(store, "/missing", 5)
  expectSync(store)
  const missing = file.steps.length - 2
  putPages(store, "/later", 6)
  expectSync(store)
  return file.after((step, write) => step !== missing || !isLog(write))
}

/** After the new tree, only /k1 appears in the log. Its number is just below /k2's. */
function savedAgain(): MemoryFile {
  const file = afterGap()
  const { store, disk } = mounted(file, SIZES)
  expect(disk.volume.hasGap).toBe(true)
  expect(store.mkdir("/new", 0o755)).toBe(-Errno.NOSPC)
  for (let i = 0; i < APART + 2; i++) {
    expect(store.chmod("/k1", 0o600 + i)).toBe(0)
    expectSync(store)
  }
  return file.crashed(() => false)
}

test("after a gap and a new tree, creating a file cannot overwrite a saved file", () => {
  const file = savedAgain()
  const roots = readRoots(file).map((root) => root[R.NEXT_FILE])
  const { store } = mounted(file, SIZES)
  const handle = store.open("/new", CREATE, 0o644)
  if (handle >= 0) {
    expect(store.write(handle, new Uint8Array(PAGE).fill(99), 0)).toBe(PAGE)
    expect(store.close(handle)).toBe(0)
  }
  expectSync(store)
  const after = restart(file)
  expectPages(after, "/k2", [2])
  expect(handle).toBe(-Errno.NOSPC)
  expect(roots).toEqual([EXHAUSTED, EXHAUSTED])
  expect(after.stat("/new", false, newStat())).toBe(-Errno.NOENT)
})

test("a wrapped counter in both root records leaves saved files accessible", () => {
  const file = savedAgain()
  const sumSeed = 1
  for (const root of readRoots(file)) {
    root[R.NEXT_FILE] = EXHAUSTED + 10
    root[R.SUM] = checksum(root, 0, R.SUM, sumSeed)
    file.write(new Uint8Array(root.buffer), { at: (root[R.GENERATION]! & 1) * PAGE })
  }
  file.flush()
  const { store } = mounted(file, SIZES)
  expect(store.open("/new", CREATE, 0o644)).toBe(-Errno.NOSPC)
  expectPages(store, "/k2", [2])
  putPages(store, "/k2", 8)
  expectRemoved(store, "/k3")
  expectSync(store)
  const after = restart(file)
  expectPages(after, "/k2", [8])
  expect(after.stat("/k3", false, newStat())).toBe(-Errno.NOENT)
  expect(after.mkdir("/new", 0o755)).toBe(-Errno.NOSPC)
})

test("without a number for a new folder, a mount leaves the old one with its files", () => {
  const file = new MemoryFile()
  const emptied = { name: "tmp", owner: 0, mode: 0o755 }
  const { store } = mounted(file, SIZES)
  expect(store.mkdir("/tmp", 0o755)).toBe(0)
  putPages(store, "/tmp/old", 1)
  store.w[Head.NEXT_FILE] = LAST_FILE
  putPages(store, "/last", 7, 2)
  expectSync(store)
  const next = mounted(file, SIZES, emptied).store
  expect(next.w[Head.NEXT_FILE]).toBe(EXHAUSTED)
  expectPages(next, "/tmp/old", [1])
  const stat = newStat()
  expect(next.stat("/last", false, stat)).toBe(0)
  expect(stat.ino).toBe(LAST_FILE)
  expectPages(next, "/last", [7, 7])
  putPages(next, "/last", 9, 2)
  expectRemoved(next, "/tmp/old")
  expectSync(next)
  const saved = file.crashed(() => false)
  const after = mounted(saved, SIZES, emptied).store
  expect(after.stat("/tmp", false, newStat())).toBe(0)
  expect(after.stat("/tmp/old", false, newStat())).toBe(-Errno.NOENT)
  expectPages(after, "/last", [9, 9])
  expectRemoved(after, "/last")
  expectSync(after)
  expect(after.open("/new", CREATE, 0o644)).toBe(-Errno.NOSPC)
})

test("clearing the skipped last commit cannot reopen file numbers before the first tree", () => {
  const file = new Recorder()
  const { store } = mounted(file, SIZES)
  putPages(store, "/keep", 1)
  expectSync(store)
  store.w[Head.NEXT_FILE] = LAST_FILE
  const from = file.steps.length - 1
  putPages(store, "/last", 2)
  expectSync(store)
  const left = file.after((step, write) => step < from || !isContents(write))
  const next = mounted(left, SIZES)
  expect(next.disk.volume.hasGap).toBe(false)
  expect(next.store.stat("/last", false, newStat())).toBe(-Errno.NOENT)
  expect(next.store.open("/new", CREATE, 0o644)).toBe(-Errno.NOSPC)
  putPages(next.store, "/keep", 3)
  expectSync(next.store)
  const after = restart(left)
  expectPages(after, "/keep", [3])
  expect(after.open("/new", CREATE, 0o644)).toBe(-Errno.NOSPC)
})
