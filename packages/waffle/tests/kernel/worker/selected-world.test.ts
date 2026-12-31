import { afterAll, expect, spyOn, test } from "bun:test"
import { GONE } from "../../../kernel/abi/calls.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { WorkerInRust } from "../../../kernel/core/host/worker-in-rust.ts"
import { wordsOf } from "../../../kernel/core/source.ts"
import { DISK_OWNER, Errno, P, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { DiskCore } from "../../../kernel/core/disk/disk.ts"
import { Core, modulesFor } from "../core/builds.ts"
import { CheckedCore } from "../core/checked.ts"
import { coreFile } from "../core/files.ts"
import { chooseCore, diskCore, diskWorker, forgetCore, prepareCore } from "../core/version.ts"
import { CORE_MODULES } from "../places.ts"
import { countPages } from "../given-memory.ts"
import { besideHost, chooseForFile } from "../scene.ts"
import {
  AT_CWD,
  makeWorld,
  maskIn,
  newProgramMemory,
  newWorkerWith,
  OTHER,
  type World,
} from "../world.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const checked = chosen === Core.CHECKED || chosen === Core.LOADS

function stat(world: World, path: string): number {
  const start = 64
  const out = 256
  const text = new TextEncoder().encode(path)
  const { guest, five } = world
  guest.bytes.set(text, start)
  expect(five.stat(AT_CWD, FOLLOW, start, text.length, out, STAT_BYTES)).toBe(0)
  return Number(guest.view.getBigUint64(out + 32, true))
}

test("a second seat keeps its own guest and jobs on the same tables", () => {
  const world = makeWorld()
  const { kernel, at, tasks } = world
  const guest = newProgramMemory()
  let steps = 0
  const step = () => {
    steps++
  }
  const other = newWorkerWith(guest, kernel.memory, at, OTHER, tasks, step)
  expect(other.guest.memory).toBe(guest)
  expect(other.kernel).not.toBe(kernel)
  expect(other.files.questions).not.toBe(world.files.questions)
  expect(other.seat).not.toBe(world.seat)
  expect(other.kernel.memory).toBe(kernel.memory)
  expect(other.tasks).toBe(tasks)
  expect(other.kernel instanceof WorkerInRust).toBe(chosen !== Core.TYPESCRIPT)
  other.jobs.setLoad(3)
  expect(world.words[WORKER_BASE + OTHER * W.WORDS + W.Load]).toBe(3)
  expect(world.words[WORKER_BASE + kernel.worker * W.WORDS + W.Load]).toBe(0)
  const callsBefore = steps
  let paused = 0
  other.meanwhile = () => {
    paused++
  }
  other.root.put("/open/second", Uint8Array.of(1, 2, 3))
  expect(stat(other, "/open/second")).toBe(3)
  expect(world.root.read("/open/second")).toEqual(Uint8Array.of(1, 2, 3))
  expect(paused).toBe(Number(chosen !== Core.RUST))
  expect(steps > callsBefore).toBe(chosen !== Core.RUST)
})

test("replacing the Worker changes the owner of setup, calls and program actions", () => {
  const first = makeWorld()
  const second = makeWorld()
  const { seat, guest } = first
  const cleanups = seat.notes.length
  const moved = first.with({ kernel: second.kernel })
  expect(moved.guest).toBe(guest)
  expect(moved.seat).not.toBe(seat)
  expect(moved.seat.proc).toBe(seat.proc)
  expect(seat.notes).toHaveLength(cleanups)
  expect(moved.seat.notes).toHaveLength(cleanups)
  expect(moved.kernel).toBe(second.kernel)
  expect(moved.files).toBe(second.files)
  expect(moved.stops).toBe(second.stops)
  expect(moved.binding).toBe(second.binding)
  expect(moved.calls).toBe(second.calls)
  moved.root.put("/open/moved", Uint8Array.of(6, 7))
  expect(first.root.isThere("/open/moved")).toBe(false)
  expect(stat(moved, "/open/moved")).toBe(2)
  expect(second.root.read("/open/moved")).toEqual(Uint8Array.of(6, 7))
  const { slot } = seat.proc
  moved.programs.setRunning(slot, true)
  expect(second.kernel.proc(slot, P.Active)).toBe(1)
  expect(first.kernel.proc(slot, P.Active)).toBe(0)
  moved.jobs.setRoom(7)
  expect(second.jobs.room).toBe(7)
  expect(first.jobs.room).toBe(0)
})

function checkBuild(world: World, isChecked: boolean): void {
  const { kernel, at, tasks } = world
  const next = newWorkerWith(newProgramMemory(), kernel.memory, at, OTHER, tasks)
  expect(next.kernel.core).toBeDefined()
  expect(next.kernel.core).not.toBe(kernel.core)
  expect(next.kernel.core instanceof CheckedCore).toBe(isChecked)
  expect(next.files.lock).toBe(next.kernel.mutex)
  expect(stat(next, "/open/a")).toBe(4096)
  const owner = diskWorker(kernel.memory, at, (table) => {
    const disk = diskCore(table)
    expect(disk instanceof CheckedCore).toBe(isChecked)
    expect(wordsOf(disk.modules)).toBe(kernel.memory)
    return new DiskCore(disk)
  })
  expect(owner.kernel.worker).toBe(DISK_OWNER)
  const replies = spyOn(owner.side, "answered")
  try {
    next.wakes.diskAnswered()
    world.wakes.diskAnswered()
    expect(replies).toHaveBeenCalledTimes(2)
  } finally {
    replies.mockRestore()
  }
}

inRust(
  "later Workers and the disk use their own world's build after another selection",
  async () => {
    const world = makeWorld()
    const other = checked || !CORE_MODULES ? Core.RUST : Core.CHECKED
    const select = await prepareCore(other, coreFile)
    try {
      select()
      const second = makeWorld()
      checkBuild(world, checked)
      forgetCore()
      checkBuild(second, other === Core.CHECKED)
      expect(() => makeWorld()).toThrow(/chooseForFile/)
      expect(() =>
        newWorkerWith(newProgramMemory(), new SharedArrayBuffer(0), world.at, OTHER, []),
      ).toThrow(/chooseForFile/)
    } finally {
      await chooseCore(chosen, coreFile)
    }
  },
)

inRust("a scene rejects a missing or foreign host before opening the seat", async () => {
  const { binding } = makeWorld()
  const { kernel } = binding
  const foreign = makeWorld().binding
  await expect(besideHost({ kernel, core: undefined })).rejects.toThrow(
    "another build owns these tables",
  )
  await expect(besideHost({ kernel, core: foreign.core })).rejects.toThrow(
    "wrong tables for the host core",
  )
  const other = await besideHost(binding, OTHER)
  expect(other.kernel.memory).toBe(kernel.memory)
  expect(other.kernel.core).not.toBe(binding.core)
  expect(other.kernel.core instanceof CheckedCore).toBe(checked)
})

inRust("a missing host cannot replace the modules registered before the first seat", async () => {
  const { at, kernel: owner } = makeWorld()
  const modules = await modulesFor(chosen, coreFile, at)
  if (!modules) throw new Error("expected Rust modules")
  const memory = wordsOf(modules)
  const kernel = new WorkerInRust(memory, at, owner.worker)
  await expect(besideHost({ kernel, core: undefined })).rejects.toThrow(
    "another build owns these tables",
  )
  const next = newWorkerWith(newProgramMemory(), memory, at, OTHER, [])
  expect(next.binding.core?.modules.kernel).toBe(modules.kernel)
  expect(next.kernel.core instanceof CheckedCore).toBe(checked)
})

function refusedCount({ kernel }: World): string {
  try {
    countPages(kernel, 1)
  } catch (error) {
    if (error instanceof Error && error.constructor === Error) return error.message
    throw error
  }
  throw new Error("the missing effect was accepted")
}

inRust("a missing counter reply, an errno and success without a change all fail", () => {
  const world = makeWorld()
  const { kernel } = world
  const count = spyOn(kernel.core!, "countMemory")
  try {
    count.mockReturnValueOnce(undefined)
    expect(refusedCount(world)).toBe("the host did not count the pages")
    for (const answer of [-Errno.IO, 0, 1]) {
      count.mockReturnValueOnce(answer)
      expect(refusedCount(world)).toBe(
        `Worker ${kernel.worker} expected 1, received ${answer}, holds 0`,
      )
    }
    expect(count).toHaveBeenCalledTimes(4)
    expect(kernel.memoryHeld()).toBe(0)
  } finally {
    count.mockRestore()
  }
  expect(countPages(kernel, 1)).toBe(1)
  expect(kernel.memoryHeld()).toBe(1)
  expect(countPages(kernel, -1)).toBe(0)
  expect(kernel.memoryHeld()).toBe(0)
})

inRust("the selected host decides whether an idle Worker can retire", () => {
  const { kernel, at, jobs, tasks } = makeWorld()
  const other = newWorkerWith(newProgramMemory(), kernel.memory, at, OTHER, tasks)
  other.jobs.begin()
  const stamp = kernel.restingSince(OTHER)
  const retire = spyOn(kernel.core!, "endResting").mockReturnValueOnce(false)
  try {
    expect(jobs.retire(OTHER, stamp)).toBe(false)
    expect(kernel.restingSince(OTHER)).toBe(stamp)
    expect(jobs.retire(OTHER, stamp)).toBe(true)
    expect(retire).toHaveBeenCalledTimes(2)
  } finally {
    retire.mockRestore()
  }
})

test("unblocking a fatal signal reports the exit and leaves the next caller a clean seat", () => {
  const world = makeWorld()
  const { calls, guest, seat, signals, tasks } = world
  const set = 256
  const old = 264
  const term = 1n << BigInt(Signal.TERM - 1)
  guest.view.setBigUint64(set, term, true)
  expect(maskIn(world, MaskChange.Block, set, old)).toBe(0)
  expect(signals.kill(seat.proc.pid, Signal.TERM)).toBe(0)
  expect(calls.gone(seat.proc)).toBe(false)
  expect(maskIn(world, MaskChange.Unblock, set, old)).toBe(GONE)
  expect(guest.view.getBigUint64(old, true)).toBe(term)
  expect(calls.gone(seat.proc)).toBe(true)
  seat.proc = tasks[1]!
  expect(maskIn(world, MaskChange.Set, 0, old)).toBe(0)
  expect(guest.view.getBigUint64(old, true)).toBe(0n)
})
