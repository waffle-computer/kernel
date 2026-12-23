/** Every size that a page may choose works to its last row, and the tables stay whole. */
import { expect, test } from "bun:test"
import { Head, LoadField } from "../../files/src/shared/layout.ts"
import { SharedStore } from "../../files/src/shared/shared-store.ts"
import { newStat, OpenFlag, ROOT_INO } from "../../files/src/store.ts"
import { Kernel, WaitFor } from "./kernel.ts"
import { BLOCK_BYTES, Errno, Kept, MOST_BLOCKS, MOST_PIPES, MOST_PROCS, NONE, P, ProcState, WORD_BYTES } from "./layout.ts"
import { FIRST_PROCESS_LOAD, kernelLayout, newMemory, type Sizes } from "./memory.ts"

const WORKER = 1
const OTHER = 2
const PAGES = 64
const LIMIT_MS = 100_000
const FEWEST: Sizes = { processes: 32, pipes: 16, blocks: 32 }
const MOST: Sizes = { processes: MOST_PROCS, pipes: MOST_PIPES, blocks: MOST_BLOCKS }
/** The last bit of one word of a mask, and the first of the next. */
const UNEVEN: Sizes = { processes: 33, pipes: 17, blocks: 33 }

function newKernel(sizes: Sizes) {
  const at = kernelLayout({ ...sizes, pages: PAGES })
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const kernel = new Kernel(memory, at, WORKER)
  const page = kernel.createHost(WORKER)
  return { at, memory, kernel, page, program: kernel.fork(page) }
}
/** Asks until the answer is an error, and answers what was given. */
function takeAll(take: () => number): number[] {
  const taken: number[] = []
  for (let got = take(); got >= 0; got = take()) taken.push(got)
  return taken
}

for (const sizes of [FEWEST, UNEVEN, {}, MOST]) {
  const name = `${sizes.processes ?? "the usual"} processes`

  test(`${name}: no table reaches into the next`, () => {
    const { at, memory } = newKernel(sizes)
    const ends = [at.ringBytes, at.blockBytes, at.blockBytes + at.blocks * BLOCK_BYTES, at.base * WORD_BYTES + at.bytes]
    expect(ends).toEqual(ends.toSorted((a, b) => a - b))
    expect(at.base * WORD_BYTES).toBe(at.blockBytes + at.blocks * BLOCK_BYTES)
    expect(memory.byteLength).toBe(ends.at(-1)!)
    expect(at.undo).toBe(Head.LOADS + (FIRST_PROCESS_LOAD + at.processes) * LoadField.WORDS)
    expect(at.maskWords * 32).toBeGreaterThanOrEqual(at.processes)
  })

  test(`${name}: programs get all rows but the last, which are for the page`, () => {
    const { at, kernel, page, program } = newKernel(sizes)
    const children = takeAll(() => kernel.fork(program))
    expect(children.length).toBe(at.processes - Kept.Procs - 2)
    expect(kernel.fork(program)).toBe(-Errno.AGAIN)
    const own = takeAll(() => kernel.fork(page))
    expect(own.length).toBe(Kept.Procs)
    expect(kernel.procHigh).toBe(at.processes)
    expect(new Set([page, program, ...children, ...own]).size).toBe(at.processes)
    expect(kernel.audit()).toEqual([])

    // The last row can be waited for, sent a signal, and collected.
    const last = children.at(-1)!
    kernel.end(last, 7)
    const out = new Int32Array(2)
    expect(kernel.wait(program, WaitFor.Pid, kernel.proc(last, P.Pid), false, out)).toBe(0)
    expect(out[1]).toBe(7)
    expect(kernel.proc(last, P.State)).toBe(ProcState.Free)
    expect(kernel.fork(program)).toBe(last)

    for (const slot of children.concat(own)) kernel.end(slot, 0)
    while (kernel.wait(program, WaitFor.Any, 0, false, out) === 0 && out[0] !== 0);
    while (kernel.wait(page, WaitFor.Any, 0, false, out) === 0 && out[0] !== 0);
    expect(kernel.procHigh).toBe(program + 1)
    expect(kernel.audit()).toEqual([])
  }, LIMIT_MS)

  test(`${name}: a Worker that ends takes every one of its programs along`, async () => {
    const { at, memory, kernel, page, program } = newKernel(sizes)
    takeAll(() => kernel.fork(program))
    const other = new Kernel(memory, at, OTHER)
    await other.recover(WORKER)
    expect(kernel.proc(page, P.State)).not.toBe(ProcState.Running)
    expect(other.procHigh).toBeLessThanOrEqual(program + 1)
    expect(other.audit()).toEqual([])
  }, LIMIT_MS)

  test(`${name}: every pipe and every block can be used`, () => {
    const { at, kernel, page, program } = newKernel(sizes)
    const pipes = takeAll(() => kernel.newPipe(program))
    expect(pipes.length).toBe(at.pipes - Kept.Pipes)
    expect(takeAll(() => kernel.newPipe(page)).length).toBe(Kept.Pipes)
    expect(Math.max(...pipes) < at.pipes).toBe(true)
    const blocks = takeAll(() => kernel.reserve(program, 1))
    expect(blocks.length).toBeGreaterThanOrEqual(at.blocks - Kept.Blocks)
    expect(new Set(blocks).size).toBe(blocks.length)
    expect(kernel.blockAt(Math.max(...blocks)) + BLOCK_BYTES).toBeLessThanOrEqual(at.base * WORD_BYTES)
  })
}

for (const rows of [1024, undefined, 2 ** 17]) {
  test(`${rows ?? "the usual"} files: a file for every row`, () => {
    const { at, memory } = newKernel({ rows })
    const store = new SharedStore(memory, at, WORKER)
    const create = (n: number): number => store.open(ROOT_INO, `/${n}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    let made = 0
    let handle = create(made)
    for (; handle >= 0; handle = create(++made)) store.close(handle)
    expect(handle).toBe(-Errno.NOSPC)
    // The first row means "none", and the second is the root.
    expect(made).toBe(at.inodes - 2)
    expect(store.stat(ROOT_INO, `/${made - 1}`, true, newStat())).toBe(0)
  }, LIMIT_MS)
}

test("a size that cannot be is refused", () => {
  for (const processes of [0, 31, 32.5, MOST_PROCS + 1, NONE, Number.NaN]) expect(() => kernelLayout({ processes })).toThrow(RangeError)
  for (const pipes of [0, 15, MOST_PIPES + 1]) expect(() => kernelLayout({ pipes })).toThrow(RangeError)
  for (const blocks of [0, 31, MOST_BLOCKS + 1]) expect(() => kernelLayout({ blocks })).toThrow(RangeError)
})
