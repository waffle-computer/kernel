/// <reference lib="webworker" />
/** A shipped Worker for programs that a page can also ask for one mapped file, a save and a read, see `page.ts`. */
import { Access, Open } from "../../../../../kernel/abi/wire.ts"
import { Answer, OpenHow } from "../../../../../kernel/core/shared-numbers.ts"
import { Busy, MappingCalls } from "../../../../../kernel/shared-memory/calls.ts"
import { workerBuffers } from "../../../../../kernel/shared-memory/delivery/worker.ts"
import { wakeDisk } from "../../../../../kernel/shared-memory/delivery/system.ts"
import type { ToWorker } from "../../../../../kernel/worker/messages.ts"
import { bind } from "../../../../../kernel/worker/start/join.ts"
import { workerWith } from "../../../../../kernel/worker/receive.ts"
import type { RustCore } from "../../../../../kernel/core.ts"
import { Errno } from "../../../../../kernel/tables/layout.ts"
import { LockTaken } from "../../../../../kernel/tables/lock.ts"
import { Head } from "../../../../../kernel/tables/store.ts"
import { NO_THREAD, Unfinished } from "../../../../../kernel/worker/task/unfinished.ts"
import { beginInMemory } from "../../../given-memory.ts"
import type { Admission } from "../fixture.ts"
import { MARK, Operation, PAGE, READ } from "./shared.ts"

const { receive, running, serve } = workerWith(bind)
const PAGES = 24
const READ_BYTES = 1 << 18

interface Held {
  readonly slot: number
  readonly caller: number
  readonly fd: number
  readonly first: number
  readonly part: number
}
let held: Held | undefined

const coreHere = (): RustCore => {
  const { core } = running().host
  return core
}
function must(answer: number, what: string): number {
  if (answer < 0) throw new Error(`${what}: ${answer}`)
  return answer
}
/** Until this Worker gets the lock. */
function locked(call: () => number, what: string): number {
  for (;;) {
    const answer = call()
    if (answer !== Answer.BUSY) return must(answer, what)
    running().kernel.awaitLock()
  }
}
function openNew(core: RustCore, caller: number, path: string): number {
  const bytes = new TextEncoder().encode(path)
  const how = OpenHow.FOLLOW | Access.READ | Access.WRITE
  core.stage.set(bytes)
  return must(core.locked("open_staged", caller, Open.CREAT, how, 0o600, bytes.length), path)
}
/** Maps a page of a new file. Nobody has its buffer yet. */
function map(path: string): number {
  const core = coreHere()
  const slot = must(core.createHost(), "process")
  must(core.settleIn(slot), "folder")
  if (!beginInMemory(core, slot, PAGES, PAGES)) throw new Error("no memory")
  core.setMemoryPages(running().kernel.memoryOf(slot), PAGES)
  const caller = core.caller(slot)
  const fd = openNew(core, caller, path)
  const { mapping_begin: begin } = core.kernel as unknown as Admission
  const first = locked(
    () => begin(caller, Operation.Map, fd, 0n, PAGE, READ, 0, 0, PAGE, 0, PAGE),
    "map",
  )
  const calls = new MappingCalls(core)
  const copy = locked(() => calls.call("mapping_copy", caller, 0), "copy")
  if (copy !== first) throw new Error(`mapping ${first} is not the first of its process`)
  const { part } = calls.map()
  held = { slot, caller, fd, first, part }
  return part
}
/** Gets the buffer, and reads or writes its first byte. */
async function touch(part: number, value?: number): Promise<number> {
  const core = coreHere()
  const buffers = workerBuffers(core)
  must(-(await buffers.request(part)), "buffer")
  const bytes = new Uint8Array(buffers.get(part)!)
  if (value !== undefined) bytes[0] = value
  return bytes[0]!
}
function unmap(): void {
  if (!held) throw new Error("nothing is mapped")
  const core = coreHere()
  const { slot, caller, fd, first, part } = held
  held = undefined
  const { mapping_finish: finish } = core.kernel as unknown as Admission
  locked(() => finish(caller, first, 0, Operation.Map, READ, false), "unmap")
  const calls = new MappingCalls(core)
  locked(() => calls.call("mapping_busy", caller, part, Busy.Take), "busy")
  const retired = locked(() => calls.call("mapping_retire", caller, part, false), "retire")
  locked(() => calls.call("mapping_busy", caller, part, Busy.Release), "not busy")
  if (retired !== 1) throw new Error("the part stays")
  workerBuffers(core).leaving(part)
  must(core.close(slot, fd) ?? -1, "close")
  core.end(slot, 0)
}
/** As `fsync` of a program, which sleeps until the disk has answered. Answers how long that took. */
function save(): number {
  const { files } = running()
  const { w } = files
  const from = performance.now()
  const ticket = Atomics.add(w, Head.SYNC_WANT, 1) + 1
  wakeDisk(w)
  for (;;) {
    const done = Atomics.load(w, Head.SYNC_DONE)
    if (done - ticket >= 0) break
    Atomics.wait(w, Head.SYNC_DONE, done)
  }
  const ms = performance.now() - from
  must(-Atomics.load(w, Head.SYNC_ERRNO), "save")
  return ms
}
/** The same with a new file to save. */
function saveNew(path: string): number {
  const core = coreHere()
  const slot = must(core.createHost(), "process")
  try {
    must(core.settleIn(slot), "folder")
    must(core.close(slot, openNew(core, core.caller(slot), path)) ?? -1, "close")
  } finally {
    core.end(slot, 0)
  }
  return save()
}
/** A read ahead gives up when somebody else has the lock. This makes it again once the lock is free. */
function patientAhead(call: () => number): Promise<number> {
  return running().files.patient(() => {
    const answer = call()
    if (answer === -Errno.AGAIN) throw new LockTaken("a read ahead found the lock taken")
    return answer
  })
}
/** Reads a whole file, whose bytes are all `MARK`. Answers how long its first bytes took, and all of them. */
async function read(path: string): Promise<{ firstMs: number; allMs: number; bytes: number }> {
  const core = coreHere()
  const { files } = running()
  const by = new Unfinished(NO_THREAD)
  const from = performance.now()
  let handle = 0
  let size = 0
  const opened = await patientAhead(() => {
    const found = core.openProgram(NO_THREAD, path, by)
    if (typeof found !== "object") return found
    ;({ handle, size } = found)
    return 0
  })
  must(opened, path)
  const into = new Uint8Array(size)
  let firstMs = 0
  try {
    for (let at = 0; at < size;) {
      const part = into.subarray(at, at + READ_BYTES)
      const count = must(
        await patientAhead(() => core.readProgram(NO_THREAD, handle, part, at, by)),
        path,
      )
      if (count === 0) throw new Error(`${path} ends after ${at} bytes`)
      if (at === 0) firstMs = performance.now() - from
      at += count
    }
  } finally {
    await core.forgetAhead(handle, files.lock)
  }
  const allMs = performance.now() - from
  if (!into.every((byte) => byte === MARK)) throw new Error(`${path} has other bytes`)
  return { firstMs, allMs, bytes: size }
}
const has = (part: number): boolean => workerBuffers(coreHere()).get(part) !== undefined

const ops = { map, touch, unmap, save, saveNew, read, has }
export type Ops = typeof ops
const isOurs = (op: string): op is keyof Ops => Object.hasOwn(ops, op)
// WebKit can crash the whole page when it ends a Worker that has a message waiting and has never read this name.
globalThis.TypeError = TypeError
addEventListener("message", (event: MessageEvent<ToWorker>) => {
  const { data } = event
  if ("op" in data && isOurs(data.op)) return void serve(data.id, ops[data.op], data.args)
  void receive(event)
})
