/** Ends that meet a process with several threads at a bad moment. One thread plays all Workers, so nothing depends on time. */
import { expect, test } from "bun:test"
import type { ExecRequest } from "../../abi/calls.ts"
import { Host } from "../host.ts"
import { Task } from "../task.ts"
import { type JobRequest, Kernel, WaitFor } from "./kernel.ts"
import { BLOCK_BASE, DISK_OWNER, Errno, Job, NONE, P, PAGE_OWNER, ProcState, Signal, signaled, THREAD_OVER } from "./layout.ts"
import { kernelLayout, newMemory } from "./memory.ts"

const MODULE = 0
const ARGUMENTS = 10
/** What another process has in its blocks. */
const OTHER = 7
const [SHELL, FIRST, SECOND, FOURTH] = [1, 2, 3, 4] as const

/** A shell in one Worker, and a program with one thread that has just begun in another. */
function scene() {
  const at = kernelLayout()
  const memory = newMemory(at)
  const kernels = new Map([SHELL, FIRST, SECOND, FOURTH, PAGE_OWNER, DISK_OWNER].map((worker) => [worker, new Kernel(memory, at, worker)]))
  const of = (worker: number): Kernel => kernels.get(worker)!
  for (const worker of [SHELL, FIRST, SECOND, FOURTH]) of(worker).addModule(MODULE, Job.Exec)
  const shell = of(SHELL).createHost(SHELL)
  const jobFor = (kernel: Kernel, slot: number): JobRequest => ({ kind: Job.Exec, module: MODULE, block: kernel.reserve(slot, ARGUMENTS), value: 0, bytes: ARGUMENTS, arena: 0, from: NONE })
  /** The Worker takes what it is given, and has its arguments. */
  const take = (worker: number): number => {
    const slot = of(worker).nextJob()
    if (slot !== NONE) of(worker).finishJob(slot)
    return slot
  }
  of(FIRST).begin()
  const program = of(SHELL).fork(shell)
  of(SHELL).dispatchJob(program, jobFor(of(SHELL), program), true)
  expect(take(FIRST)).toBe(program)
  const ownerOf = (block: number): number => of(PAGE_OWNER).words[BLOCK_BASE + block]!
  /** Another process with arguments of its own. */
  const another = (bytes = ARGUMENTS): { slot: number; block: number } => {
    const slot = of(SHELL).fork(shell)
    return { slot, block: of(SHELL).reserve(slot, bytes) }
  }
  return { of, shell, program, jobFor, take, ownerOf, another }
}

for (const isTold of [true, false]) test(`the Worker of the first thread ends ${isTold ? "when it is told to" : "by itself"} while another thread calls exec`, async () => {
  const { of, program, jobFor, take, ownerOf, another } = scene()
  const page = of(PAGE_OWNER)
  of(SECOND).begin()
  expect(of(FIRST).spawnThread(program, MODULE, 0)).toBeGreaterThan(0)
  const thread = take(SECOND)
  const job = jobFor(of(SECOND), thread)
  of(SECOND).replace(thread, job)
  expect(ownerOf(job.block)).toBe(program + 1)
  if (isTold) page.condemn(FIRST)
  of(SECOND).end(thread, THREAD_OVER)
  await page.recover(FIRST)
  expect(page.proc(program, P.Job)).toBe(Job.Exec)
  expect(ownerOf(job.block)).toBe(program + 1)
  const other = another()
  expect(other.block).not.toBe(job.block)
  of(FOURTH).begin()
  expect([take(FOURTH), take(SECOND)]).toContain(program)
  expect(ownerOf(other.block)).toBe(other.slot + 1)
  expect(page.audit(true)).toEqual([])
})

test("a Worker that is told to stop while a thread of it writes the arguments of an exec writes them nowhere else", () => {
  const { of, program, take, another } = scene()
  const kernel = of(SECOND)
  kernel.begin()
  expect(of(FIRST).spawnThread(program, MODULE, 0)).toBeGreaterThan(0)
  const thread = take(SECOND)
  const task = new Task(thread, kernel.proc(program, P.Pid), program, kernel.proc(thread, P.Thread))
  let theirs: Uint8Array = new Uint8Array(0)
  let blocks: readonly number[] = []
  // Filling a block needs no lock, so it goes on until the browser has ended the Worker.
  kernel.data = (block, count) => {
    of(PAGE_OWNER).condemn(SECOND)
    of(FIRST).end(program, of(FIRST).exitOf(program))
    const other = another(count)
    theirs = of(SHELL).data(other.block, count).fill(OTHER)
    blocks = [block, other.block]
    return Kernel.prototype.data.call(kernel, block, count)
  }
  const host = Object.assign(Object.create(Host.prototype), { kernel, hasLane: () => false, calls: { mayWait: () => {} }, files: { waited: (result: number) => result } }) as { startApart(p: Task, program: { readonly id: number }, request: ExecRequest, name: string): number }
  // It learns that it was told to stop when it takes the lock.
  expect(() => host.startApart(task, { id: MODULE }, { executable: "/next", argv: task.argv, environ: task.environ }, "next")).toThrow()
  expect(new Set(blocks).size).toBe(2)
  expect(theirs.every((byte) => byte === OTHER)).toBe(true)
  expect(of(PAGE_OWNER).audit(true)).toEqual([])
})

for (const signal of [Signal.INT, Signal.KILL]) test(`${Signal[signal]} ends a process whose first thread has left and whose other one waits for a Worker`, () => {
  const { of, shell, program } = scene()
  const kernel = of(SHELL)
  const pid = kernel.proc(program, P.Pid)
  expect(of(FIRST).spawnThread(program, MODULE, 0)).toBeGreaterThan(0)
  of(FIRST).end(program, THREAD_OVER)
  expect(kernel.kill(pid, signal, shell)).toBe(0)
  const out = new Int32Array(2)
  kernel.wait(shell, WaitFor.Pid, pid, false, out)
  expect(Array.from(out)).toEqual([pid, signaled(signal)])
  expect(kernel.proc(program, P.State)).toBe(ProcState.Free)
  expect(kernel.audit(true)).toEqual([])
})

test("the disk Worker ends after it has let go of the lock and before it wakes those who waited for it", async () => {
  const { of, program } = scene()
  const page = of(PAGE_OWNER)
  const disk = of(DISK_OWNER)
  of(FIRST).waitForDisk(program)
  const wake = page.proc(program, P.Wake)
  let lost = 0
  disk.chaos = () => {
    if (!disk.mutex.held()) lost += disk.wakes.splice(0).length
  }
  disk.wakeDiskWaiters()
  expect(lost).toBe(1)
  expect(page.proc(program, P.Wake)).toBe(wake)
  await page.endDiskWaits()
  expect(page.proc(program, P.Wake)).not.toBe(wake)
})

test("whoever is about to end gets no child any more, which the signal would have missed", () => {
  const { of, shell, program } = scene()
  const kernel = of(FIRST)
  const group = kernel.proc(program, P.Group)
  const before = kernel.fork(program)
  expect(before).toBeGreaterThan(0)
  of(SHELL).setProc(shell, P.Group, 0)
  expect(of(SHELL).killGroup(group, Signal.KILL)).toBe(0)
  expect(kernel.proc(before, P.Kill)).toBe(Signal.KILL)
  expect(kernel.fork(program)).toBe(-Errno.AGAIN)
})
