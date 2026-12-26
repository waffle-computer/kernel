import { expect, test } from "bun:test"
import { checksum, layoutOf, PAGE, SharedStore, OpenFlag, ROOT_INO } from "../../kernel/core.ts"
import { Damaged } from "../../../store/disk/damage.ts"
import { HandleLost, Unreadable } from "../../../store/disk/disk-file.ts"
import { NODE_WORDS } from "../../../store/disk/node.ts"
import { nodeReader } from "../../../store/disk/node-reader.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"

const WINDOW = 16

/** Counts what is read, and can fail at one block. */
class CountedFile extends MemoryFile {
  reads: number[] = []
  bad: { block: number; error: Error } | undefined
  override read(into: Uint8Array, options: { at: number }): number {
    const block = options.at / PAGE
    this.reads.push(into.length / PAGE)
    if (this.bad && this.bad.block >= block && this.bad.block < block + into.length / PAGE)
      throw this.bad.error
    return super.read(into, options)
  }
}
/** The node in `block` says `value` everywhere. Gives its checksum. */
function node(file: MemoryFile, block: number, value: number): number {
  const words = new Int32Array(NODE_WORDS).fill(value)
  file.write(new Uint8Array(words.buffer), { at: block * PAGE })
  return checksum(words, 0, NODE_WORDS, block)
}
function filled(blocks: number): { file: CountedFile; sums: number[] } {
  const file = new CountedFile()
  return { file, sums: Array.from({ length: blocks }, (_, block) => node(file, block, block + 1)) }
}

test("nodes that lie together are read together", () => {
  const { file, sums } = filled(4 * WINDOW)
  const read = nodeReader(file)
  for (const [block, sum] of sums.entries())
    expect(read(block, sum).every((word) => word === block + 1)).toBe(true)
  expect(file.reads).toEqual([1, WINDOW, 1, WINDOW, 1, WINDOW, 1, WINDOW])
})

test("nodes that lie apart are read one by one", () => {
  const { file, sums } = filled(20 * WINDOW)
  const read = nodeReader(file)
  for (let block = 0; block < sums.length; block += WINDOW)
    expect(read(block, sums[block]!)[0]).toBe(block + 1)
  expect(file.reads).toEqual(Array.from({ length: 20 }, () => 1))
})

test("a block that got something else since it was read is read again", () => {
  const { file, sums } = filled(WINDOW)
  const read = nodeReader(file)
  for (const [block, sum] of sums.entries()) read(block, sum)
  const sum = node(file, 5, 1000)
  expect(read(5, sum)[0]).toBe(1000)
  expect(() => read(5, sum + 1)).toThrow(Damaged)
})

test("whoever changes a node does not change what the next reader gets", () => {
  const { file, sums } = filled(WINDOW)
  const read = nodeReader(file)
  read(0, sums[0]!)
  read(1, sums[1]!).fill(0)
  expect(read(1, sums[1]!)[0]).toBe(2)
})

test("a block that cannot be read costs only itself", () => {
  const { file, sums } = filled(WINDOW)
  file.bad = { block: 7, error: new Error("the device cannot read") }
  const read = nodeReader(file)
  for (const [block, sum] of sums.entries()) {
    if (block === 7) expect(() => read(block, sum)).toThrow(Unreadable)
    else expect(read(block, sum)[0]).toBe(block + 1)
  }
})

test("an open file that ended is told as such", () => {
  const { file, sums } = filled(WINDOW)
  const read = nodeReader(file)
  read(0, sums[0]!)
  file.bad = { block: 7, error: new HandleLost("ended") }
  expect(() => read(1, sums[1]!)).toThrow(HandleLost)
  file.bad = undefined
  expect(read(1, sums[1]!)[0]).toBe(2)
})

test("the last nodes of a file are read too when it ends before 64 KiB are full", () => {
  const { file, sums } = filled(WINDOW + 3)
  const read = nodeReader(file)
  for (const [block, sum] of sums.entries()) expect(read(block, sum)[0]).toBe(block + 1)
})

test("a walk through a large volume that was just opened reads its names in few pieces", () => {
  const sizes = { inodes: 16384, dentries: 32768, handles: 32, pages: 256 }
  const at = layoutOf(sizes)
  const file = new CountedFile()
  const open = (): { store: SharedStore; disk: ReturnType<typeof openVolume> } => {
    const memory = new SharedArrayBuffer(at.bytes)
    const disk = openVolume(memory, at, 9, file)
    const store = new SharedStore(memory, at, 1)
    store.onSync = () => disk.commit()
    store.loader = disk.loader
    return { store, disk }
  }
  const first = open()
  first.disk.checkpointAt = 1
  for (let d = 0; d < 100; d++) {
    expect(first.store.mkdir(ROOT_INO, `/d${d}`, 0o755)).toBe(0)
    for (let i = 0; i < 100; i++)
      first.store.close(
        first.store.open(ROOT_INO, `/d${d}/f${i}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644),
      )
  }
  expect(first.store.sync()).toBe(0)
  expect(first.store.mkdir(ROOT_INO, "/last", 0o755)).toBe(0)
  expect(first.store.sync()).toBe(0)

  file.reads = []
  const second = open()
  let seen = 0
  for (let d = 0; d < 100; d++) {
    const h = second.store.open(ROOT_INO, `/d${d}`, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
    expect(second.store.readdir(h, 2, () => ++seen > 0)).toBe(0)
    second.store.close(h)
  }
  expect(seen).toBe(10_000)
  const nodes = second.disk.index.tree.loaded
  expect(nodes).toBeGreaterThan(200)
  expect(file.reads.length).toBeLessThan(nodes / 4)
})
