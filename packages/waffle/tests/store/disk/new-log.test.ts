import { afterAll, expect, test } from "bun:test"
import { PAGE } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { Loss } from "../../../store/disk/loss.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { SEGMENT } from "../../../store/disk/space.ts"
import {
  filled,
  lostOne,
  remove,
  save,
  settle,
  SIZES,
  type Volume,
  writeTree,
  wrongIn,
  wrongWith,
} from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import { isLog } from "../recorder.ts"
import { UnreadFile } from "../unread-file.ts"

await chooseForFile(afterAll)

/**
 * After a loss a volume goes on in a new log. A power cut can take back both root records that lead there, and leave the log. The next
 * start finds the same loss and begins that log once more, in the same segment. What the first try has left there must never count.
 */
const HANG_MS = 120_000
const [NEW, NEW_VALUE] = ["/new", 7]

interface Begun extends Volume {
  /** Where the first try's log begins, and how many commits it has. */
  readonly first: number
  readonly commits: number
}
/** Both records lead to the loss. Each commit of the first try removes a file. */
function begunBefore(commits: number): Begun {
  const volume = filled()
  settle(volume)
  const lost = lostOne(volume)
  const file = new MemoryFile(lost)
  const tried = { ...volume, file, ...mounted(file, SIZES), paths: new Map(volume.paths) }
  for (const one of Array.from(volume.paths.keys()).slice(0, commits)) {
    remove(tried, one)
    expect(tried.store.sync()).toBe(0)
  }
  const first = readRoots(file)[0]![R.LOG_BLOCK]!
  expect(readRoots(lost).map((root) => root[R.LOG_BLOCK])).not.toContain(first)
  file.write(lost.bytesAt(0, 2 * PAGE), { at: 0 })
  file.flush()
  return { ...volume, file, first, commits }
}
/** The device doesn't give what the first try has written there. */
function withoutLog<F extends UnreadFile>(file: F, { first, commits }: Begun): F {
  for (let i = 0; i < commits; i++) file.unread.set(first + i, Infinity)
  return file
}
/** It gives everything again as soon as a commit is written. */
class SoonRead extends UnreadFile {
  override write(from: Uint8Array, options: { at: number }): number {
    if (isLog({ at: options.at, bytes: from.slice() })) this.unread.clear()
    return super.write(from, options)
  }
}
/** A record doesn't have the checksum of the commit before the gap. */
function placeOf(loss: Loss | undefined): readonly number[] | undefined {
  if (!loss) return undefined
  const { segment, at, group } = loss.place
  return [segment, at, group, loss.seen]
}

const COMMITS = [1, 3]
test.each(COMMITS)(
  "a volume saves in a log that is begun again over %i commits that can't be read, and they don't count later",
  (commits) => {
    const volume = begunBefore(commits)
    const file = withoutLog(new UnreadFile(volume.file), volume)
    const { store, disk } = mounted(file, SIZES)
    expect(disk.loss).toBeDefined()
    put(store, NEW, NEW_VALUE)
    expect(store.sync()).toBe(0)
    expect(readRoots(file)[0]![R.LOG_BLOCK]).toBe(volume.first)
    file.unread.clear()
    const next = mounted(file, SIZES)
    expect(placeOf(next.disk.loss)).toEqual(placeOf(disk.loss))
    expect(valueOf(next.store, NEW)).toBe(NEW_VALUE)
    expect(wrongWith(volume, next)).toEqual([])
  },
  HANG_MS,
)
test.each(COMMITS)(
  "nor do %i commits count when the device gives them again, and a power cut takes what was saved over them",
  (commits) => {
    const volume = begunBefore(commits)
    const file = withoutLog(new SoonRead(volume.file), volume)
    const { store } = mounted(file, SIZES)
    put(store, NEW, NEW_VALUE)
    expect([store.sync(), file.refused > 0]).toEqual([0, true])
    const left = file.after((_, write) => !isLog(write))
    expect(readRoots(left)[0]![R.LOG_BLOCK]).toBe(volume.first)
    const next = mounted(left, SIZES)
    expect(next.disk.loss).toBeDefined()
    expect(wrongWith(volume, next)).toEqual([])
  },
  HANG_MS,
)
test(
  "a log goes on over a block that can't be read",
  () => {
    const volume = filled()
    settle(volume)
    const file = new UnreadFile(volume.file)
    const { store, disk } = mounted(file, SIZES)
    save(store)
    const { segment, at } = disk.log.place
    // The next commits go here.
    for (let i = 0; i < 4; i++) file.unread.set((segment * SEGMENT + at) / PAGE + i, Infinity)
    for (let i = 0; i < 4; i++) save(store)
    expect(file.unread.size).toBe(0)
    writeTree({ ...volume, file, store, disk })
    expect(wrongIn(volume, file)).toEqual([])
  },
  HANG_MS,
)
