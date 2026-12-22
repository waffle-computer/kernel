/** What the terminals changed in the shared kernel, on the tables alone. Each of these fails without its change. */
import { expect, test } from "bun:test"
import { Worker } from "node:worker_threads"
import { SharedStore } from "../../files/src/shared/shared-store.ts"
import { Errno, newStat, OpenFlag, ROOT_INO } from "../../files/src/store.ts"
import { Disposition, Kernel } from "../../combined/kernel/kernel.ts"
import { F, G, KEPT_BLOCKS, MAX_BLOCKS, MAX_PROCS, NONE, P, PAGE_OWNER, PROC_BASE, Signal, WOULD_BLOCK } from "../../combined/kernel/layout.ts"
import { bufferOf, newMemory, storeLayout } from "../../combined/kernel/memory.ts"

const at = storeLayout(64)
const EPIPE = 64
const USR1 = 10
const TERM = 15
function world(): { page: Kernel; one: Kernel; other: Kernel } {
  const memory = newMemory(at)
  SharedStore.format(bufferOf(memory), at, false)
  return { page: new Kernel(memory, at, PAGE_OWNER), one: new Kernel(memory, at, 0), other: new Kernel(memory, at, 1) }
}
const pipeOf = (kernel: Kernel, slot: number, fd: number): number => kernel.fileWord(kernel.file(slot, fd), F.Object)
const byte = new Uint8Array(1)

test("the page never waits for the lock, and whoever drops it does the rest", () => {
  const { page, one } = world()
  let done = 0
  one.mutex.onDropped = () => void done++
  one.lock()
  expect(page.tryUpdate(() => void done++)).toBe(false)
  expect(done).toBe(0)
  one.commit()
  expect(done).toBe(1)
  expect(page.tryUpdate(() => void done++)).toBe(true)
  expect(done).toBe(2)
})

test("a Worker learns which of its processes were woken, each once", () => {
  const { one, other } = world()
  const writer = one.createHost(0)
  const sleepers = [other.createHost(1), other.createHost(1), other.createHost(1)]
  const pipes = sleepers.map((slot) => {
    const [from, to] = other.pipe(slot, false) as readonly [number, number]
    expect(other.readPipe(slot, pipeOf(other, slot, from), false, byte)).toBe(WOULD_BLOCK)
    return pipeOf(other, slot, to)
  })
  one.writePipe(writer, pipes[1]!, false, byte)
  const woken: number[] = []
  other.takeWoken((slot) => void woken.push(slot))
  expect(woken).toEqual([sleepers[1]!])
  other.takeWoken((slot) => void woken.push(slot))
  expect(woken).toHaveLength(1)
})

test("a stopped program neither ends nor runs a handler before it goes on", () => {
  const { one, other } = world()
  const [slot, caught] = [one.createHost(0), one.createHost(0)]
  const send = (to: number, signal: number): number => other.kill(other.proc(to, P.Pid), signal)
  one.dispose(caught, USR1, Disposition.Handle, false)
  for (const to of [slot, caught]) send(to, Signal.STOP)
  send(slot, TERM)
  send(caught, USR1)
  expect([one.isStopped(slot), one.isEnding(slot), one.deliverable(caught)]).toEqual([true, false, false])
  for (const to of [slot, caught]) send(to, Signal.CONT)
  expect([one.isStopped(slot), one.isEnding(slot), one.deliverable(caught)]).toEqual([false, true, true])
})

test("a write of nothing finds no broken pipe", () => {
  const { one } = world()
  const slot = one.createHost(0)
  const [from, to] = one.pipe(slot, false) as readonly [number, number]
  const pipe = pipeOf(one, slot, to)
  one.close(slot, from)
  expect(one.writePipe(slot, pipe, false, new Uint8Array(0))).toBe(0)
  expect(one.writePipe(slot, pipe, false, byte)).toBe(-EPIPE)
})

test("the mode of an open file can change, also when it has no name any more", () => {
  const memory = newMemory(at)
  SharedStore.format(bufferOf(memory), at, false)
  const store = new SharedStore(bufferOf(memory), at, 1)
  const handle = store.open(ROOT_INO, "file", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(store.chmodOpen(handle, 0o600)).toBe(0)
  const stat = newStat()
  store.stat(ROOT_INO, "file", true, stat)
  expect(stat.mode).toBe(0o600)
  store.unlink(ROOT_INO, "file")
  expect(store.chmodOpen(handle, 0o640)).toBe(0)
  store.close(handle)
  expect(store.chmodOpen(handle, 0o640)).toBe(-Errno.BADF)
})

test("a process of the page is woken where the page waits for it", async () => {
  const { page, one } = world()
  const [reader, writer] = [page.createHost(PAGE_OWNER), one.createHost(0)]
  const [from, to] = page.pipe(reader, false) as readonly [number, number]
  expect(page.readPipe(reader, pipeOf(page, reader, from), false, byte)).toBe(WOULD_BLOCK)
  const { words } = page
  const woken = new Worker("const { workerData: { words, at, seen }, parentPort } = require('node:worker_threads'); parentPort.postMessage('ready'); parentPort.postMessage(Atomics.wait(words, at, seen, 5000))", {
    eval: true,
    workerData: { words, at: PROC_BASE + reader * P.WORDS + P.Wake, seen: page.parkedAt },
  })
  const said = (): Promise<unknown> => new Promise((resolve) => void woken.once("message", resolve))
  expect(await said()).toBe("ready")
  const answer = said()
  await Bun.sleep(50)
  one.writePipe(writer, pipeOf(page, reader, to), false, byte)
  expect(await answer).toBe("ok")
  await woken.terminate()
})

test("a child connects to other computers in the way of its parent", () => {
  const { one } = world()
  const parent = one.createHost(0)
  one.setProc(parent, P.Gateway, 7)
  expect(one.proc(one.fork(parent), P.Gateway)).toBe(7)
})

test("without a free row there is no other process, and nothing changes", () => {
  const { one } = world()
  for (let i = 0; i < MAX_PROCS; i++) expect(one.createHost(0)).toBeGreaterThanOrEqual(0)
  const next = one.words[G.NextPid]
  expect(one.createHost(0)).toBe(-Errno.AGAIN)
  expect(one.words[G.NextPid]).toBe(next)
  expect(one.audit()).toEqual([])
})

const LARGE = new Uint8Array(5000)
/** Pipes with more in each than fits without a block, until there are no more blocks for them. */
function fillAll(kernel: Kernel, slot: number): { from: number; to: number }[] {
  const pipes: { from: number; to: number }[] = []
  for (;;) {
    const [from, to] = (kernel.pipe(slot, false) as readonly [number, number]).map((fd) => kernel.fileWord(kernel.file(slot, fd), F.Object)) as [number, number]
    if (kernel.writePipe(slot, to, true, LARGE) < LARGE.length) return pipes
    pipes.push({ from, to })
  }
}
test("pipes leave blocks to those who cannot do with less", () => {
  const { one } = world()
  const slot = one.createHost(0)
  expect(fillAll(one, slot)).toHaveLength(MAX_BLOCKS - KEPT_BLOCKS)
  expect(one.words[G.Blocks]).toBe(MAX_BLOCKS - KEPT_BLOCKS)
  expect(one.reserve(slot, 1)).toBeGreaterThanOrEqual(0)
  expect(one.audit()).toEqual([])
})

test("a pipe gets the block of one that is empty again", () => {
  const { one } = world()
  const slot = one.createHost(0)
  const pipes = fillAll(one, slot)
  const [, to] = one.pipe(slot, false) as readonly [number, number]
  expect(one.writePipe(slot, pipeOf(one, slot, to), true, LARGE)).toBeLessThan(LARGE.length)
  one.readPipe(slot, pipes[0]!.from, true, new Uint8Array(LARGE.length))
  expect(one.writePipe(slot, pipeOf(one, slot, to), true, new Uint8Array(4096).fill(7))).toBeGreaterThan(0)
  expect(one.words[G.Blocks]).toBe(MAX_BLOCKS - KEPT_BLOCKS)
  expect(one.audit()).toEqual([])
})

test("whoever waits for room in a pipe goes on when the pipe gets a block", () => {
  const { one } = world()
  const [slot, waiting] = [one.createHost(0), one.createHost(0)]
  const pipes = fillAll(one, slot)
  const [, to] = one.pipe(slot, false) as readonly [number, number]
  const pipe = pipeOf(one, slot, to)
  expect(one.writePipe(slot, pipe, true, new Uint8Array(3000))).toBe(3000)
  const woken: number[] = []
  one.onWake = (who) => void woken.push(who)
  expect(one.writePipe(waiting, pipe, false, new Uint8Array(3000))).toBe(WOULD_BLOCK)
  one.readPipe(slot, pipes[0]!.from, true, new Uint8Array(LARGE.length))
  expect(woken).toEqual([])
  expect(one.writePipe(slot, pipe, true, new Uint8Array(3000))).toBe(3000)
  expect(woken).toEqual([waiting])
})

test("a program's arguments get the block of an empty pipe when there is no other", () => {
  const { one } = world()
  const slot = one.createHost(0)
  const pipes = fillAll(one, slot)
  for (let i = 0; i < KEPT_BLOCKS; i++) expect(one.reserve(slot, 1)).toBeGreaterThanOrEqual(0)
  expect(one.reserve(slot, 1)).toBe(NONE)
  one.readPipe(slot, pipes[3]!.from, true, new Uint8Array(LARGE.length))
  expect(one.reserve(slot, 1)).toBeGreaterThanOrEqual(0)
  expect(one.audit()).toEqual([])
})
