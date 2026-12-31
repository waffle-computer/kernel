import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EAGAIN, EINVAL, EPERM } from "../../../../core/control/errno.ts"
import { answerOf, valueOf } from "../../../../kernel/core/reply.ts"
import { Step } from "../../../../kernel/core/shared-numbers.ts"
import { Busy, MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { atomicInstruction } from "../../../../kernel/shared-memory/exchange/atomic.ts"
import { Change, type Publication } from "../../../../kernel/shared-memory/publication.ts"
import { LockTaken } from "../../../../kernel/tables/lock.ts"
import { END } from "../../../../kernel/tables/store.ts"
import { Core } from "../builds.ts"
import { Operation, PROT } from "../mapping-fixture.ts"
import { chooseForFile } from "../../scene.ts"
import { OTHER } from "../../workers.ts"
import { copy, scene } from "../../shared-memory/fixture.ts"
import { callsOf, counted, lockOf, Mapped, onPage, PROGRAM, SET_USER } from "./fixture.ts"
import type { Held, Start } from "./remote.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const HIGH = (1n << 63n) + 9n
const PIECE = 16_384
const AtomicOp = { Load: 0x10, Add: 0x1e, CompareExchange: 0x48 } as const

inRust("stores of a program change the file's version once, before the first byte", () => {
  const file = new Mapped(PROGRAM | SET_USER)
  const { run, data, map } = scene()
  Atomics.store(file.brings, 0, HIGH)
  const before = file.facts()
  expect(before.isOfImage).toBe(true)
  data[copy + 5] = 77
  data[copy + 2 * PIECE] = 78
  run.note(copy, 1)
  run.note(copy + 2 * PIECE, 1)
  const { program } = file
  const { api, calls } = program
  const id = calls.call("mapping_copy", program.caller, 0)
  file.hold(Change.Program, (held) => {
    expect(calls.call("mapping_fill", program.caller, id)).toBe(0)
    program.core.stage.fill(0xab)
    const seen = run.exchange({ ...map, seen: HIGH }, held)
    expect(seen).toBe(HIGH + 1n)
    expect(held.brings).toBe(seen)
    expect(program.core.stage.every((byte) => byte === 0xab)).toBe(true)
    const exchanged = calls.call("mapping_exchange", program.caller, id, seen, 0, false)
    expect(exchanged).toBe(0)
  })
  expect(api.mapping_finish(program.caller, id, 0, Operation.Map, PROT, true)).toBe(0)
  expect(calls.call("mapping_next", program.caller, 0)).toBe(id)
  expect(calls.map().flags & MapFlag.Filled).toBe(MapFlag.Filled)
  expect(calls.map().seen).toBe(HIGH + 1n)
  const after = file.facts()
  expect(after.contents).toBeGreaterThan(before.contents)
  expect(after.modified).toBeGreaterThan(before.modified)
  expect(after.changed).toBe(after.contents)
  expect(after).toMatchObject({ brings: HIGH + 1n, isOfImage: false, isOpen: false })
  // Linux keeps it for stores in a mapping too. Only `write` takes it away.
  expect(after.mode).toBe(PROGRAM | SET_USER)
  expect([file.home[5], file.home[2 * PIECE]]).toEqual([77, 78])
  expect(Array.from(file.marks)).toEqual([HIGH + 1n, 0n, HIGH + 1n, 0n])
})

inRust("the inode of a stored file waits for the disk Worker after that", () => {
  const file = new Mapped(PROGRAM, true)
  file.settle()
  expect(file.facts().isDirty).toBe(false)
  file.hold(Change.Program, (held) => held.raise())
  expect(file.facts().isDirty).toBe(true)
  expect(file.facts().firstDirty).not.toBe(END)
})

inRust("an exchange without a new byte and a read leave the file as it was", () => {
  // Only an inode that the disk keeps can become dirty at all.
  const file = new Mapped(PROGRAM, true)
  file.settle()
  const { run, map, data } = scene()
  const before = file.facts()
  const isClean = (): void => {
    expect(file.facts()).toEqual(before)
    expect(file.facts()).toMatchObject({ isDirty: false, firstDirty: END })
  }
  isClean()
  // A note without another byte, as after a store of what is there already.
  data[copy + 9] = 0
  run.note(copy, PIECE)
  expect(run.hasStores(map)).toBe(true)
  file.hold(Change.Program, (held) => expect(run.exchange(map, held)).toBe(before.brings))
  isClean()
  file.home[3] = 21
  file.hold(Change.Program, (held) => {
    data[copy] = 1
    expect(run.exchange({ ...map, twin: 0 }, held)).toBe(before.brings)
  })
  isClean()
  const { program, fd } = file
  const load = atomicInstruction(AtomicOp.Load, copy + PIECE, 0n, 0n)
  file.hold(Change.Program, (held) => {
    data[copy] = 0
    expect(run.exchange(map, held, load.onFile(held.buffer)).seen).toBe(before.brings)
  })
  isClean()
  const read = () => callsOf(program).read_at(program.caller, fd, 0, 8, Step.WHOLE)
  expect(file.transfer().needed(answerOf(read()))).toBe(file.part)
  file.hold(Change.File, (held) => {
    const reply = read()
    expect(valueOf(reply)).toBe(8)
    file.transfer().finish(answerOf(reply), file.part, held, false)
  })
  expect(program.core.stage[3]).toBe(21)
  isClean()
  expect(file.marks.every((mark) => mark === 0n)).toBe(true)
})

inRust("an atomic beside other stores needs one new version for its whole hold", () => {
  const file = new Mapped()
  const { run, map, data } = scene()
  const { core, program } = counted(file.program.core)
  const add = atomicInstruction(AtomicOp.Add, copy + PIECE, 5n, 0n)
  data[copy + 1] = 9
  run.note(copy, 2)
  const first = file.hold(
    Change.Program,
    (held) => run.exchange(map, held, add.onFile(held.buffer)),
    file.program,
    core,
  )
  expect(first).toEqual({ seen: 2n, value: 0n })
  expect(program).toEqual([true, false])
  expect(Array.from(file.marks)).toEqual([1n, 2n, 0n, 0n])
  const between = file.facts()
  // It can store, so it counts as a store even when it fails.
  const failing = atomicInstruction(AtomicOp.CompareExchange, copy + PIECE, 1n, 2n)
  const second = file.hold(
    Change.Program,
    (held) => run.exchange({ ...map, seen: 2n }, held, failing.onFile(held.buffer)),
    file.program,
    core,
  )
  expect(second).toEqual({ seen: 3n, value: 5n })
  expect(program).toEqual([true, false, true])
  expect(file.facts().contents).toBeGreaterThan(between.contents)
  expect(file.home[PIECE]).toBe(5)
})

inRust("a file call finishes its copy although somebody else has the lock, on the page too", () => {
  for (const by of [(file: Mapped) => file.program, onPage]) {
    const file = new Mapped(PROGRAM | SET_USER)
    const host = by(file)
    const { fd, program } = file
    const before = file.facts()
    const write = () => callsOf(program).write(program.caller, fd, PIECE - 1, 2, Step.WHOLE)
    expect(file.transfer().needed(answerOf(write()))).toBe(file.part)
    expect(file.facts()).toEqual(before)
    const other = lockOf(file, program.core)
    const copyBytes = (held: Publication): void => {
      program.core.stage.set([4, 5])
      const reply = write()
      expect(reply).toBe(2n)
      const written = file.facts()
      expect(written.contents).toBeGreaterThan(before.contents)
      expect(written).toMatchObject({ isOfImage: false, brings: before.brings })
      other.take()
      file.transfer().finish(answerOf(reply), file.part, held, true)
      expect(other.waits()).toBe(0)
      other.free()
      expect(file.facts()).toEqual({ ...written, brings: before.brings + 1n })
    }
    file.hold(Change.File, copyBytes, program, other.core)
    expect(Array.from(file.home.subarray(PIECE - 2, PIECE + 2))).toEqual([0, 4, 5, 0])
    expect(Array.from(file.marks)).toEqual([1n, 1n, 0n, 0n])
    const again = lockOf(file, host.core)
    const raiseOnly = (held: Publication): void => {
      again.take()
      expect(held.raise()).toBe(2n)
      expect(again.waits()).toBe(0)
      again.free()
    }
    file.hold(Change.File, raiseOnly, host, again.core)
  }
})

inRust("a Worker waits for the lock with Busy and publishes once", () => {
  const file = new Mapped()
  const before = file.facts()
  const other = lockOf(file, file.program.core)
  file.hold(
    Change.Program,
    (held) => {
      other.take()
      expect(held.raise()).toBe(before.brings + 1n)
      expect(other.waits()).toBe(1)
    },
    file.program,
    other.core,
  )
  expect(file.facts().brings).toBe(before.brings + 1n)
  expect(file.facts().contents).toBeGreaterThan(before.contents)
  file.free()
})

inRust("the page may not wait, so it hears of the lock before anything has changed", () => {
  const file = new Mapped()
  const page = onPage(file)
  const before = file.facts()
  file.hold(
    Change.Program,
    (held) => {
      const other = lockOf(file, page.core)
      other.take()
      expect(() => held.raise()).toThrow(LockTaken)
      other.free()
      expect(file.facts()).toEqual(before)
      expect(held.brings).toBe(before.brings)
      expect(held.raise()).toBe(before.brings + 1n)
    },
    page,
  )
  file.free()
  expect(file.facts().isOfImage).toBe(false)
})

inRust(
  "a real Worker with the lock lets the holder of Busy go on",
  async () => {
    const file = new Mapped()
    const { at } = file.h.world
    const { modules } = file.program.core
    const worker = new Worker(new URL("./remote.ts", import.meta.url))
    try {
      const held = Promise.withResolvers<Held>()
      worker.onmessage = ({ data }: MessageEvent<Held>) => held.resolve(data)
      worker.onerror = (event) => held.reject(new Error(event.message))
      const before = file.facts()
      file.busy(Busy.Take)
      const publication = file.publication(Change.Program)
      worker.postMessage({ modules, at, owner: OTHER + 1 } satisfies Start)
      expect(await held.promise).toEqual({ hasLock: true })
      expect(file.h.world.lockHolder).toBe(OTHER + 2)
      expect(publication.raise()).toBe(before.brings + 1n)
      file.busy(Busy.Release)
      file.free()
      expect(file.facts().contents).toBeGreaterThan(before.contents)
    } finally {
      worker.terminate()
    }
  },
  30_000,
)

inRust("nobody publishes without Busy, on an old look or for a part that is not there", () => {
  const file = new Mapped()
  const { page, program, part } = file
  const { mapping_publish } = callsOf(program)
  const before = file.facts()
  const refusal = (touches: boolean, brings = before.brings, reference = part): number =>
    mapping_publish(program.caller, reference, brings, touches)
  for (const touches of [true, false]) {
    expect(refusal(touches)).toBe(-EPERM)
    file.busy(Busy.Take, page)
    expect(refusal(touches)).toBe(-EPERM)
    file.busy(Busy.Release, page)
    file.busy(Busy.Take)
    expect(refusal(touches, before.brings + 1n)).toBe(-EAGAIN)
    expect(refusal(touches, before.brings, 0)).toBe(-EINVAL)
    expect(refusal(touches, before.brings, 1 << 20)).toBe(-EINVAL)
    // The row of the file has the same numbers as the one of a part.
    expect(refusal(touches, before.brings, file.snapshot().file)).toBe(-EPERM)
    file.busy(Busy.Release)
  }
  expect(file.facts()).toEqual(before)
  const late = file.hold(Change.File, (held) => held)
  expect(() => late.raise()).toThrow("Could not publish")
  expect(late.brings).toBe(before.brings)
  expect(file.facts()).toEqual(before)
})
