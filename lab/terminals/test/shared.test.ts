/** What the terminals changed in the shared kernel, on the tables alone. Each of these fails without its change. */
import { expect, test } from "bun:test"
import { SharedStore } from "../../files/src/shared/shared-store.ts"
import { Errno, newStat, OpenFlag, ROOT_INO } from "../../files/src/store.ts"
import { Disposition, Kernel } from "../../combined/kernel/kernel.ts"
import { F, P, PAGE_OWNER, Signal, WOULD_BLOCK } from "../../combined/kernel/layout.ts"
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
