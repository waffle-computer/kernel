/** What a rescue does when the number for the next file is one that no file can have. */
import { afterAll, expect, test } from "bun:test"
import { Errno, OpenFlag } from "../../../kernel/tables/files.ts"
import { Head, LAST_FILE, PAGE } from "../../../kernel/tables/store.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { checksum } from "../../../store/log/checksum.ts"
import { check } from "../../kernel/audit/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted, rescued, rescuedLater } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { isLog, Recorder } from "../recorder.ts"
import { expectPages, expectSync, putPages } from "./checked.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 1024, pages: 256 }
const FILES = 400
const SAVED_TOGETHER = 50
const ROOT_SUM_SEED = 1
const pathOf = (i: number): string => `/file-${i}`
/** What is in each byte of the file. */
const valueOf = (i: number): number => 1 + (i & 0x7f)

/** The first byte of a whole page, or why there is none. */
function look(store: Programs, path: string): number {
  const handle = store.open(path, OpenFlag.READ, 0)
  if (handle < 0) return handle
  const page = new Uint8Array(PAGE)
  const count = store.read(handle, page, 0)
  expect(store.close(handle)).toBe(0)
  return count === PAGE ? page[0]! : count
}

test("lost+found does not take the number of a file that the rescue shows", () => {
  const file = new Recorder()
  const { store } = mounted(file, SIZES)
  putPages(store, "/first", 7)
  expectSync(store)
  store.w[Head.NEXT_FILE] = LAST_FILE
  putPages(store, "/last", 1)
  expectSync(store)
  const missing = file.steps.length - 2
  putPages(store, "/first", 8)
  putPages(store, "/last", 2)
  expectSync(store)
  const left = file.after((step, write) => step !== missing || !isLog(write))
  const reader = rescuedLater(left, SIZES)!
  expectPages(reader, "/lost+found/#2", [8])
  expectPages(reader, `/lost+found/#${LAST_FILE}`, [2])
  expect(check(reader)).toEqual([])
})

function putTree({ store, disk }: Mounted): void {
  for (let i = 0; i < FILES; i++) {
    putPages(store, pathOf(i), valueOf(i))
    if ((i + 1) % SAVED_TOGETHER === 0) expectSync(store)
  }
  disk.checkpointAt = 0
  while (disk.checkpoints === 0) disk.step()
  disk.checkpointAt = Infinity
  // Until both root records lead to the tree.
  for (let i = 0; i <= APART; i++) {
    expect(store.chmod(pathOf(0), 0o600 + i)).toBe(0)
    expectSync(store)
  }
}
function wrapCounter(file: MemoryFile): void {
  for (const root of readRoots(file)) {
    root[R.NEXT_FILE] = LAST_FILE + 20
    root[R.SUM] = checksum(root, 0, R.SUM, ROOT_SUM_SEED)
    file.write(new Uint8Array(root.buffer), { at: (root[R.GENERATION]! & 1) * PAGE })
  }
  file.flush()
}
/** The files whose contents a rescue shows wrongly when this block of the tree is damaged. */
function wrongWithout(file: MemoryFile, block: number): string[] {
  const damaged = file.crashed(() => true)
  damaged.data[block * PAGE + PAGE / 2]! ^= 1
  const { store } = rescued(damaged, SIZES)
  return Array.from({ length: FILES }, (_, i) => ({ i, seen: look(store, pathOf(i)) }))
    .filter(({ i, seen }) => ![valueOf(i), -Errno.NOENT, -Errno.IO].includes(seen))
    .map(({ i, seen }) => `${pathOf(i)} reads ${seen} without block ${block}`)
}

test("with a wrapped counter a rescue still says which contents are lost", () => {
  const file = new MemoryFile()
  const volume = mounted(file, SIZES)
  putTree(volume)
  const leaves: number[] = []
  volume.disk.index.tree.each(({ block, level }) => {
    if (block !== 0 && level === 0) leaves.push(block)
  })
  expect(leaves.length).toBeGreaterThan(1)
  // Their inodes come back from the log, which does not say where their contents are.
  for (let i = 0; i < FILES; i += 3) expect(volume.store.chmod(pathOf(i), 0o640)).toBe(0)
  expectSync(volume.store)
  wrapCounter(file)
  expect(leaves.flatMap((block) => wrongWithout(file, block)).slice(0, 5)).toEqual([])
})
