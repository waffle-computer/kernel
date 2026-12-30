/** Bind real Rust instances on the same tables as the page, without the comparison driver. */
import { expect, spyOn, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { causeOf, endLeft, newSeat, parkPlacement } from "../../../kernel/abi/placement.ts"
import { bindWorker } from "../../../kernel/core/host/bind.ts"
import { formatFiles } from "../../../kernel/core/new-files.ts"
import { areaOf } from "../../../kernel/core/tables.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { folderOf, inThread, pageFolder } from "../../../kernel/node/folder/install.ts"
import { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { BrokenWord, Caller } from "../../../kernel/core/shared-numbers.ts"
import {
  DISK_OWNER,
  F,
  G,
  Job,
  LANES,
  MOST_PROCS,
  NONE,
  P,
  PAGE_OWNER,
  ProcState,
} from "../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD, kernelLayout } from "../../../kernel/tables/memory.ts"
import { Condemned } from "../../../kernel/tables/process.ts"
import { Durable, Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { makePlace } from "../../../kernel/worker/program.ts"
import { ProgramHost } from "../../../kernel/worker/suspend-host.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { I32, Kind } from "../../../kernel/worker/wasm-code.ts"
import { WasmWaitImport } from "../../../memory/wasm-format.ts"
import { build, call, constant, I64 } from "./module.ts"
import { ownCore } from "../apps/own-core.ts"
import { isInRust } from "../core/files.ts"
import { noteBroken } from "../page/broken-note.ts"
import { memoryFor, pageCore } from "../page/api/memory.ts"

const inRust = test.skipIf(!isInRust())
const NUMBER = 2
const BIRTH = 3

function scene(number = NUMBER) {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const { memory, core } = memoryFor(at)
  const { coreOf } = ownCore((ofBuild) => ofBuild)
  if (!core || !coreOf) throw new Error("the Worker needs its own Rust instance")
  formatFiles(memory, at, Durable.NO)
  const page = new Scheduler(memory, at, PAGE_OWNER)
  page.mutex.mayPark = false
  pageCore(page, core)!.makeReady()
  page.core!.allow(number, BIRTH)
  const join = (birth: number) =>
    bindWorker({ memory, at, number, bell: undefined, birth }, (around) => coreOf(core, around))
  return { page, core, at, join }
}

for (const number of [NUMBER, LANES]) {
  inRust(
    `only the current life of Worker ${number} can clear its area and serve a terminal note`,
    () => {
      const { page, core, at, join } = scene(number)
      const area = areaOf(core, at, number)
      area.fill(0xa5)
      expect(join(BIRTH - 1)).toBeUndefined()
      expect(area.every((byte) => byte === 0xa5)).toBe(true)
      const { kernel, files } = join(BIRTH)!
      expect(area.every((byte) => byte === 0)).toBe(true)
      expect(files.lock).toBe(kernel.mutex)
      expect(files.memory).toBe(kernel.memory)
      expect(files.at).toBe(at)
      expect(files.w.buffer).toBe(kernel.words.buffer)
      expect(files.w.byteOffset).toBe(at.base * Int32Array.BYTES_PER_ELEMENT)
      kernel.take()
      page.words[G.Notes] = 1
      kernel.mutex.drop()
      expect(page.words[G.Notes]).toBe(0)
      expect(page.mutex.holder).toBe(0)
    },
  )
}

inRust("a Worker that found broken tables leaves terminal notes alone on unlock", () => {
  const { kernel } = scene().join(BIRTH)!
  kernel.take()
  kernel.words[G.Notes] = 1
  noteBroken(kernel)
  expect(() => kernel.awaitLock()).toThrow(Condemned)
  expect(kernel.mutex.holder).toBe(0)
  expect(kernel.words[G.Notes]).toBe(1)
})

inRust("the page area is never cleared by a Worker binding", () => {
  const { page, core, at } = scene()
  const area = areaOf(core, at, PAGE_OWNER)
  const before = area.slice()
  const bind = () =>
    bindWorker({ memory: page.memory, at, number: PAGE_OWNER, bell: undefined, birth: 0 }, () => {
      throw new Error("used the page area")
    })
  expect(bind()).toBeUndefined()
  expect(Buffer.compare(area, before)).toBe(0)
})

inRust(
  "one disk row serves hints and fills in order, even after an interrupted request",
  async () => {
    const { files } = scene().join(BIRTH)!
    const order: string[] = []
    const interrupted = new Error("interrupted")
    const hint = files.patient(() => {
      order.push("hint")
      if (order.length === 1) return BLOCK
      throw interrupted
    })
    const fill = files.patient(() => {
      order.push("fill")
      return 31
    })
    await expect(hint).rejects.toBe(interrupted)
    expect(await fill).toBe(31)
    expect(order).toEqual(["hint", "hint", "fill"])
  },
)

function program() {
  const { page, join } = scene()
  const binding = join(BIRTH)!
  const { kernel, files } = binding
  const image = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  const unused = (): never => {
    throw new Error("unexpected compile")
  }
  const host = new ProgramHost(binding, image, { compile: unused, companion: unused })
  const { calls } = host
  const { core } = calls
  const slot = core.createHost()
  expect(slot).toBeGreaterThanOrEqual(0)
  const task = makeTask(slot, kernel.proc(slot, P.Pid))
  return { page, kernel, files, host, calls, core, slot, task }
}

function closeInAnotherProgram({ kernel, calls, core }: ReturnType<typeof program>): void {
  const slot = core.createHost()
  expect(slot).toBeGreaterThanOrEqual(0)
  try {
    const pairs = core.pipes(slot, 1)
    if (typeof pairs === "number") throw new Error(`no pipe: ${pairs}`)
    const [fd] = pairs[0]!
    expect(kernel.file(slot, fd)).toBeGreaterThanOrEqual(0)
    const placement = parkPlacement<Task>(calls, () => {
      throw new Error("unexpected wait")
    })
    const wanted = [
      { module: "wasi_snapshot_preview1", name: "fd_close", params: [I32], results: [I32] },
    ]
    const place = makePlace({ wanted, outside: { initial: 1, maximum: 1 } }, calls, placement, core)
    place.guest.bind(place.memory!)
    place.seat.proc = makeTask(slot, kernel.proc(slot, P.Pid))
    place.beside!.enter(slot)
    const source = build({
      imports: wanted,
      functions: [{ export: "run", results: [I32], code: constant(fd).concat(call(0)) }],
    })
    const { run } = new WebAssembly.Instance(new WebAssembly.Module(source), place.imports).exports
    if (typeof run !== "function") throw new Error("missing entry")
    expect(run()).toBe(0)
    expect(kernel.file(slot, fd)).toBe(NONE)
  } finally {
    kernel.end(slot, 0)
  }
}

inRust("a negative slot cannot end a live process or stop the next program", () => {
  const running = program()
  const { kernel, host, slot, task } = running
  try {
    expect(() => kernel.end(slot - MOST_PROCS, 0)).toThrow(RangeError)
    expect(kernel.proc(slot, P.State)).toBe(ProcState.Running)
    expect(kernel.proc(slot, P.Pid)).toBe(task.pid)
    expect(kernel.words[G.Broken]).toBe(BrokenWord.NONE)
    expect(kernel.mutex.holder).toBe(0)
    closeInAnotherProgram(running)
  } finally {
    kernel.end(slot, 0)
    host.stop()
  }
})

inRust("returning pages refuses an unknown owner before it can become the page", () => {
  const { kernel, core, host, slot } = program()
  try {
    const caller = ((DISK_OWNER + 1) << Caller.SLOT_BITS) | slot
    expect(() => core.locked("give_pages_back", caller)).toThrow(RangeError)
    expect(kernel.words[G.Broken]).toBe(BrokenWord.NONE)
  } finally {
    kernel.end(slot, 0)
    host.stop()
  }
})

inRust("a slot outside the process table cannot wrap to an active thread", () => {
  const { kernel, core, host, slot } = program()
  try {
    core.setRunning(slot, true)
    expect(() => core.setRunning(slot + MOST_PROCS, false)).toThrow(RangeError)
    expect(kernel.proc(slot, P.Active)).toBe(1)
    expect(kernel.words[G.Broken]).toBe(BrokenWord.NONE)
  } finally {
    core.setRunning(slot, false)
    kernel.end(slot, 0)
    host.stop()
  }
})

inRust(
  "the page and Worker finish folder closes with the lock free and keep pending terminal work",
  () => {
    const { calls, kernel, slot, host, page } = program()
    try {
      let dropped = false
      page.mutex.onDropped = () => {
        dropped = true
      }
      const open = pageFolder(page)
      expect(pageFolder(page)).toBe(open)
      inThread(() => {
        throw new Error("no folder has been mounted")
      })(calls)
      expect(calls.core.inFolder).toBeFunction()
      for (const owner of [page, kernel]) {
        const closes = spyOn(folderOf(owner), "closeNow").mockImplementation(() => {
          expect(owner.mutex.holder).toBe(0)
        })
        owner.take()
        owner.words[G.Notes] = 1
        owner.mutex.drop()
        expect(closes).toHaveBeenCalledTimes(1)
        closes.mockRestore()
        expect(owner.onClosedInFolder).toBeFunction()
      }
      expect(dropped).toBe(true)
      expect(kernel.words[G.Notes]).toBe(0)
    } finally {
      kernel.end(slot, 0)
      host.stop()
    }
  },
)

inRust("a handler borrows the pending question and a reused slot keeps neither answer", () => {
  const { kernel, core, files, host, calls, slot, task } = program()
  try {
    const questions = core.pending
    const sent: number[] = []
    files.questions.tell = ({ number }) => sent.push(number)
    const note = calls.noteOf(newSeat(task))
    expect(questions.request(slot, 1, 2, 3, { name: "outer" })).toBe(true)
    expect(calls.takeAskedPage(task)).toBe(true)
    // It is for one wait.
    expect(calls.takeAskedPage(task)).toBe(false)
    const back = note.putAside()
    expect(questions.request(slot, 1, 2, 3, { name: "inner" })).toBe(true)
    expect(sent).toHaveLength(2)
    expect(questions.stateOf(slot)).toBe(sent[1]!)
    back()
    expect(questions.stateOf(slot)).toBe(sent[0]!)
    note.forget()
    expect(questions.stateOf(slot)).toBe(0)
    expect(questions.request(slot, 1, 2, 3, { name: "lost" })).toBe(true)
    const state =
      kernel.at.base + Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS + LoadField.STATE
    kernel.words[state] = LoadState.DONE
    files.greet(slot)
    expect(questions.stateOf(slot)).toBe(0)
    expect(kernel.words[state]).toBe(LoadState.NONE)
  } finally {
    kernel.end(slot, 0)
    host.stop()
  }
})

inRust("a nested wait borrows the mask and a jump leaves no suspended mask", () => {
  const { host, calls, core, kernel, slot, task } = program()
  try {
    const placement = parkPlacement<Task>(calls, () => {
      throw new Error("unexpected wait")
    })
    const { seat } = makePlace(
      {
        wanted: [{ module: "runtime_proc", name: "sigsuspend" }],
        outside: { initial: 1, maximum: 1 },
      },
      calls,
      placement,
      core,
    )
    seat.proc = task
    const saved = 17
    core.setSuspended(slot, 1, saved)
    expect(kernel.proc(slot, P.Suspended)).toBe(1)
    const restore = seat.notes.map((note) => note.putAside())
    expect(kernel.proc(slot, P.Suspended)).toBe(0)
    core.setSuspended(slot, 1, 23)
    for (const back of restore) back()
    expect(kernel.proc(slot, P.Suspended)).toBe(1)
    expect(kernel.proc(slot, P.SavedMask)).toBe(saved)
    endLeft(seat)
    expect(kernel.proc(slot, P.Suspended)).toBe(0)
  } finally {
    kernel.end(slot, 0)
    host.stop()
  }
})

inRust("the two wait imports link on unshared memory and fail without sleeping", () => {
  const { host, calls, kernel, core, slot, task } = program()
  try {
    const placement = parkPlacement<Task>(calls, () => {
      throw new Error("unshared memory cannot wait")
    })
    const wanted = Object.values(WasmWaitImport).map((name) => ({
      module: "runtime_proc",
      name,
      params: [I32, name === WasmWaitImport.Wait32 ? I32 : I64, I64, I32],
      results: [I32],
    }))
    const source = build({
      imports: wanted,
      functions: [],
      exports: wanted.map(({ name }, index) => [name, Kind.FUNCTION, index]),
    })
    const outside = { initial: 1, maximum: 1 }
    const place = makePlace({ wanted, outside }, calls, placement, core)
    place.guest.bind(place.memory!)
    place.seat.proc = task
    place.beside!.enter(slot)
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(source), place.imports)
    const wait32 = exports[WasmWaitImport.Wait32]
    const wait64 = exports[WasmWaitImport.Wait64]
    if (typeof wait32 !== "function" || typeof wait64 !== "function")
      throw new Error("missing wait")
    expect(wait32(0, 0, -1n, 0)).toBe(-1)
    expect(wait64(0, 0n, -1n, 0)).toBe(-1)
  } finally {
    kernel.end(slot, 0)
    host.stop()
  }
})

function blockedRead({ calls, kernel, core, slot, task }: ReturnType<typeof program>) {
  const pairs = core.pipes(slot, 1)
  if (typeof pairs === "number") throw new Error(`no pipe: ${pairs}`)
  const [read] = pairs[0]!
  const file = kernel.file(slot, read)
  expect(file).toBeGreaterThanOrEqual(0)
  kernel.addModule(0, Job.Thread)
  kernel.begin()
  core.setIdle(false)
  expect(core.spawnThread(slot, 0, 0, 0n)).toBeGreaterThan(0)
  task.threaded = true
  const second = core.nextJob(true)
  expect(second).toBeGreaterThanOrEqual(0)
  core.finishJob(second)
  const waiting = new Error("waiting on the pipe")
  const placement = parkPlacement<Task>(calls, () => {
    throw waiting
  })
  const wanted = [{ module: "wasi_snapshot_preview1", name: "fd_read" }]
  const place = makePlace({ wanted, outside: { initial: 1, maximum: 1 } }, calls, placement, core)
  place.guest.bind(place.memory!)
  const view = new DataView(place.memory!.buffer)
  view.setUint32(0, 16, true)
  view.setUint32(4, 1, true)
  place.seat.proc = task
  place.beside!.enter(slot)
  const readFile = place.imports.wasi_snapshot_preview1!.fd_read
  if (typeof readFile !== "function") throw new Error("missing fd_read")
  try {
    readFile(read, 0, 1, 8)
    throw new Error("the empty pipe did not block")
  } catch (error) {
    expect(causeOf(place.seat, error)).toBe(waiting)
  }
  expect(kernel.proc(slot, P.Uses)).toBe(file + 1)
  expect(core.close(slot, read)).toBe(0)
  expect(kernel.fileWord(file, F.Refs)).toBe(1)
  return { file, seat: place.seat }
}

for (const lost of [false, true])
  inRust(
    `a held file is released when ${lost ? "the Worker disappears" : "the handler jumps away"}`,
    () => checkRelease(lost),
  )

async function checkRelease(lost: boolean): Promise<void> {
  const running = program()
  const { host, page, kernel, slot } = running
  try {
    const { seat, file } = blockedRead(running)
    if (lost) {
      await new Undertaker(page).find({ number: NUMBER, gone: Promise.resolve() })
      expect(() => kernel.heed()).toThrow(Condemned)
    } else endLeft(seat)
    expect(page.proc(slot, P.Uses)).toBe(0)
    expect(page.fileWord(file, F.Refs)).toBe(0)
    expect(page.mutex.holder).toBe(0)
  } finally {
    host.stop()
  }
}
