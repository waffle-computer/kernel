/** The jobs of released commands, through the host bindings used before a lane installs its bridge. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { parkPlacement } from "../../../../kernel/abi/placement.ts"
import {
  EACCES,
  EAGAIN,
  ECHILD,
  EFAULT,
  ENOENT,
  ESRCH,
  writeByteString,
} from "../../../../kernel/abi/wire.ts"
import { makeGuestImports } from "../../../../kernel/calls/imports.ts"
import { exited, FD_CLOEXEC, P } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { endProcess, forkProcess } from "../../processes.ts"
import { chooseForFile } from "../../scene.ts"
import { makeWorld } from "../../world.ts"

const core = await chooseForFile(afterAll)
const PROC = "runtime_proc"
const OUT = 128
const PATH = 256
const DIR = 512
const JOB = 4
const NOWAIT = 1
const NAMES = [
  "exec_access",
  "inherited_fd",
  "interrupted",
  "job_of",
  "kill_job",
  "pipe",
  "poll",
  "wait_job",
] as const

function jobs(park?: () => void) {
  const world = makeWorld()
  const { seat, guest, calls } = world
  const wanted = NAMES.map((name) => ({ module: PROC, name }))
  const imports = makeGuestImports(
    wanted,
    seat,
    guest,
    calls,
    parkPlacement(calls, () => {
      if (!park) throw new Error("unexpected wait for a job")
      park()
    }),
  )
  function call(name: (typeof NAMES)[number], ...args: number[]): number {
    const fn = imports[PROC]![name]
    if (typeof fn !== "function") throw new Error(name)
    return fn(...args)
  }
  return { world, call, view: guest.view }
}

test("poll leaves the child's exit for one wait, even after a bad output pointer", () => {
  const {
    world: { seat, kernel },
    call,
    view,
  } = jobs(() => {
    expect(seat.proc.forChild).toBe(true)
    expect(kernel.parkedAt).toBe(kernel.proc(seat.proc.slot, P.Wake))
    // The program can reuse the original subscription while its call is waiting.
    view.setUint32(PATH + 4, 0, true)
    endProcess(kernel, child, exited(23))
  })
  const child = forkProcess(kernel, seat.proc.slot)
  expect(child).toBeGreaterThanOrEqual(0)
  const pid = kernel.proc(child, P.Pid)
  expect(call("kill_job", pid, 0)).toBe(0)
  expect(call("wait_job", pid, NOWAIT, OUT)).toBe(-EAGAIN)
  view.setUint32(PATH, JOB, true)
  view.setUint32(PATH + 4, pid, true)
  expect(call("poll", PATH, 1, 0, OUT)).toBe(1)
  expect(view.getUint32(OUT + 4, true)).toBe(pid)
  expect(call("wait_job", pid, 0, -1)).toBe(-EFAULT)
  expect(call("wait_job", pid, 0, OUT)).toBe(0)
  expect(view.getUint32(OUT, true)).toBe(0)
  expect(view.getUint32(OUT + 4, true)).toBe(23)
  expect(call("wait_job", pid, 0, OUT)).toBe(-ECHILD)
  expect(call("kill_job", pid, 0)).toBe(-ESRCH)
})

test("job imports follow the task that has the seat and create inheritable pipe ends", () => {
  const {
    world: { seat, tasks, kernel, by },
    call,
    view,
  } = jobs()
  for (const task of tasks) {
    seat.proc = task
    expect(call("job_of", 0)).toBe(task.pid)
    expect(call("job_of", 88)).toBe(88)
    expect(call("interrupted")).toBe(0)
    expect(call("pipe", -1)).toBe(-EFAULT)
    expect(call("pipe", OUT)).toBe(0)
    const read = view.getUint32(OUT, true)
    const write = view.getUint32(OUT + 4, true)
    task.inherited = [write]
    expect(call("inherited_fd", 0)).toBe(write)
    expect(call("inherited_fd", 1)).toBe(-ENOENT)
    expect(by.write(task, write, Uint8Array.of(57))).toBe(1)
    const bytes = new Uint8Array(1)
    expect(by.read(task, read, bytes)).toBe(1)
    expect(bytes[0]).toBe(57)
    for (const fd of [read, write]) {
      expect(kernel.fdWord(task.slot, fd) & FD_CLOEXEC).toBe(0)
      expect(by.close(task, fd)).toBe(0)
    }
  }
})

test("the executable lookup uses the supplied directory and the caller's rights on Rust", () => {
  const {
    world: { seat, tasks, root, guest },
    call,
  } = jobs()
  const name = "private"
  writeByteString(name, guest.bytes, PATH)
  writeByteString("/open", guest.bytes, DIR)
  const access = () => call("exec_access", PATH, name.length, DIR, 5)
  expect(access()).toBe(-ENOENT)
  root.put("/open/private", new Uint8Array(0), 0o700)
  expect(access()).toBe(0)
  seat.proc = tasks[1]!
  expect(access()).toBe(core === Core.TYPESCRIPT ? 0 : -EACCES)
  expect(call("exec_access", -1, name.length, DIR, 5)).toBe(-EFAULT)
})
