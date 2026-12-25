/** A file in memory shares its bytes with its copies. Whoever changes one of them must never change another. */
import { expect, test } from "bun:test"
import { MemoryFile } from "./memory-file.ts"

const LONGEST = 200_000
const MOST_FILES = 6
const STEPS = 1500
const read = new Uint8Array(LONGEST)

/** The same file, and what has to be in it: now, and after a crash that loses all that was not flushed. */
interface Known {
  readonly file: MemoryFile
  now: Uint8Array
  safe: Uint8Array
}
const resized = (bytes: Uint8Array, size: number): Uint8Array => {
  const other = new Uint8Array(size)
  other.set(bytes.subarray(0, size))
  return other
}
const isRight = (file: MemoryFile, wanted: Uint8Array): boolean => {
  const into = read.subarray(0, file.getSize())
  file.read(into, { at: 0 })
  return Buffer.compare(into, wanted) === 0
}
/** The same numbers each time, below `limit`. */
function numbers(seed: number): (limit: number) => number {
  let state = seed
  return (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return Math.floor((state / 2 ** 32) * limit)
  }
}
function change(known: Known, next: (limit: number) => number): void {
  const { file } = known
  const size = file.getSize()
  switch (next(5)) {
    case 0:
      file.flush()
      known.safe = known.now.slice()
      return
    case 1: {
      const to = next(LONGEST)
      file.truncate(to)
      known.now = resized(known.now, to)
      return
    }
    case 2: {
      if (size === 0) return
      const at = next(size)
      file.data[at] = known.now[at] = next(256)
      return
    }
    default: {
      const at = next(LONGEST - 5000)
      const bytes = new Uint8Array(next(5000)).fill(next(256))
      file.write(bytes, { at })
      known.now = resized(known.now, Math.max(size, at + bytes.length))
      known.now.set(bytes, at)
    }
  }
}

test("a file and its copies change apart, whatever happens to one of them", () => {
  const next = numbers(1)
  const all: Known[] = [{ file: new MemoryFile(), now: new Uint8Array(), safe: new Uint8Array() }]
  for (let step = 0; step < STEPS; step++) {
    const from = all[next(all.length)]!
    if (next(8) === 0) {
      const { now } = from
      const copy = { file: new MemoryFile(from.file), now: now.slice(), safe: now.slice() }
      all[all.length < MOST_FILES ? all.length : next(MOST_FILES)] = copy
    } else change(from, next)
    for (const { file, now, safe } of all) {
      if (!isRight(file, now)) throw new Error(`step ${step}: a file is wrong`)
      const left = file.crashed(() => false)
      if (!isRight(left, resized(safe, now.length)))
        throw new Error(`step ${step}: what a crash leaves is wrong`)
    }
  }
})
test("bytes that a test has taken are those of one file", () => {
  const file = new MemoryFile()
  file.write(new Uint8Array(10).fill(1), { at: 0 })
  const taken = file.data
  const copy = new MemoryFile(file)
  taken[0] = 2
  expect([file.bytesAt(0, 1)[0], copy.bytesAt(0, 1)[0]]).toEqual([2, 1])
  copy.write(new Uint8Array([3]), { at: 0 })
  expect([file.bytesAt(0, 1)[0], copy.bytesAt(0, 1)[0]]).toEqual([2, 3])
})
