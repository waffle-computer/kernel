import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EAGAIN, EBADF, EINTR, EIO, ENOMEM } from "../../../../core/control/errno.ts"
import { BLOCK, FileActionKind } from "../../../../kernel/abi/calls.ts"
import { Access, Open, Resource } from "../../../../kernel/abi/wire.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import { answerOf } from "../../../../kernel/core/reply.ts"
import { Answer, NEEDS_MORE, Step } from "../../../../kernel/core/shared-numbers.ts"
import { act as actIn, LibcOpen } from "../../../../kernel/worker/task/spawn.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { makeTask } from "../../../../kernel/worker/task/task.ts"
import { NO_THREAD, Unfinished } from "../../../../kernel/worker/task/unfinished.ts"
import { Busy, Pages, PartState, Turn } from "../../../../kernel/shared-memory/calls.ts"
import { Taken } from "../../../../kernel/shared-memory/files/parts.ts"
import { NEEDS_RESIZE } from "../../../../kernel/shared-memory/transfer.ts"
import { Head, PAGE_WORDS, STEP_LOOKS } from "../../../../kernel/tables/store.ts"
import { chooseForFile } from "../../scene.ts"
import { TOOL } from "../../world.ts"
import { Core } from "../builds.ts"
import { CREATE, Volume } from "../disk-volume.ts"
import { File, heldOff, PATH, PIECE } from "../mapping-pages/file.ts"
import { bytesOf, fillText, readAt, resize, setLimits, writeAt } from "../programs.ts"
import { as } from "../stopped-sockets.ts"
import {
  coldFile,
  evict,
  HOME,
  LATER,
  longFile,
  PAGE,
  PART,
  Program,
  REST,
  SIZE,
  tick,
} from "./shared.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const RESIZE = -(2 ** 31) + 4
const text = (value: string): number[] => Array.from(new TextEncoder().encode(value))
const OPENS = { access: Access.READ | Access.WRITE, follow: true, fdFlags: 0, mode: 0o600 }

inRust("a read takes the mapped bytes from home and the rest from the pages", () => {
  const p = new Program()
  expect(p.readAt(PART - 3, 10)).toBe(Answer.DONE)
  expect(p.moved).toBe(3 | NEEDS_MORE)
  expect(p.bytes(3)).toEqual([HOME, HOME, HOME])
  expect(p.readAt(PART, REST.length)).toBe(Answer.DONE)
  expect(p.bytes(REST.length)).toEqual(text(REST))
  expect(p.raised).toBe(0)
  p.file.free()
})

inRust(
  "a write across the end changes home and the pages, and notes only the piece it has touched",
  () => {
    const p = new Program()
    expect(p.writeAt(PART - 2, Uint8Array.of(1, 2, 3, 4))).toBe(Answer.DONE)
    const count = p.moved
    expect(count).toBe(2)
    expect(p.writeAt(PART, Uint8Array.of(3, 4))).toBe(Answer.DONE)
    expect(Array.from(p.file.home.subarray(PART - 3))).toEqual([HOME, 1, 2])
    expect(Array.from(p.file.marks)).toEqual([0n, 0n, 0n, 1n])
    expect(p.raised).toBe(1)
    p.file.free()
    expect(readAt(p.file.h, p.file.fd, PART, 3)).toBe(0)
    expect(Array.from(bytesOf(p.file.h))).toEqual([3, 4, text(REST)[2]!])
  },
)

inRust("taking a part changes no byte of the stage and no need, whatever it answers", () => {
  const p = new Program()
  const { core, area, caller, imports, file } = p
  const input = Uint8Array.from({ length: core.stage.length }, (_, i) => (i * 7) % 251)
  const needs = [AREA.NEED_OF, AREA.NEED_FIRST, AREA.NEED_COUNT]
  const reply = p.calls.read_at(caller, file.fd, 0, 1, Step.WHOLE)
  expect(answerOf(reply)).toBe(Answer.NEEDS)
  expect(imports.need(caller)).toBe(file.part)
  const seen = needs.map((at) => area.getInt32(at, true))
  const check = (want: number, prepare: () => void, undo: () => void): void => {
    prepare()
    core.stage.set(input)
    expect(imports.take(caller, file.part)).toBe(want)
    expect(Array.from(core.stage)).toEqual(Array.from(input))
    expect(needs.map((at) => area.getInt32(at, true))).toEqual(seen)
    undo()
  }
  const nothing = (): void => {}
  check(
    Taken.HasToWait,
    () => (p.isHere = false),
    () => (p.isHere = true),
  )
  check(
    Taken.HasToWait,
    () => file.busy(Busy.Take, file.page),
    () => file.busy(Busy.Release, file.page),
  )
  check(Taken.Held, nothing, nothing)
  file.busy(Busy.Check)
  // A refusal leaves the need for whoever reads it after the release.
  imports.finish(caller, file.part, -EBADF, 1)
  expect(needs.map((at) => area.getInt32(at, true))).toEqual(seen)
  expect(Array.from(core.stage)).toEqual(Array.from(input))
  file.free()
})

inRust("a visit asks at once for all the ordinary pages that it wants before a mapped part", () => {
  const pages = PART / PAGE
  const volume = new Volume()
  const { h } = volume
  const fd = h.open(PATH, CREATE)
  for (let at = 0; at < 3 * PART; at += PAGE)
    expect(writeAt(h, fd, at, fillText(h, "cold"))).toBe(0)
  expect(volume.disk.commit()).toBe(0)
  evict(volume)
  const p = new Program(new File(h, fd, PART, PART))
  const asks = (at: number, bytes: number): number[] => {
    expect(p.calls.mapping_visit(p.caller, fd, BigInt(at), bytes, false)).toBe(Answer.NEEDS)
    return [AREA.NEED_FIRST, AREA.NEED_COUNT].map((word) => p.area.getInt32(word, true))
  }
  expect(asks(0, 256 * 1024)).toEqual([0, pages])
  expect(asks(PAGE + 10, 2 * PAGE)).toEqual([1, 3])
  expect(asks(PART - 1, PAGE)).toEqual([pages - 1, 1])
  expect(asks(2 * PART, 256 * 1024)).toEqual([2 * pages, pages])
  expect(p.calls.mapping_visit(p.caller, fd, BigInt(PART), 1, false)).toBe(p.file.part)
  p.file.free()
})

inRust("a part that is still being filled is not taken", () => {
  const { h, fd } = longFile()
  const p = new Program(new File(h, fd))
  expect(p.imports.take(p.caller, p.file.part)).toBe(Taken.HasToWait)
  p.file.free()
})

inRust("the kernel lock is awaited with nothing held", () => {
  const p = new Program()
  expect(heldOff(p.file.h, () => p.parts.tryTake(p.caller, p.file.part))).toBe(Answer.BUSY)
  p.file.free()
})

inRust("a change of size over several parts is no part, and only a need asks for one", () => {
  const p = new Program()
  const { area, imports, caller, file } = p
  const before = file.home.slice()
  expect(imports.take(caller, file.part)).toBe(Taken.Held)
  area.setInt32(AREA.NEED_FIRST, RESIZE, true)
  area.setUint32(AREA.NEED_COUNT, file.part, true)
  expect(imports.need(caller)).toBe(NEEDS_RESIZE)
  // The answer of a step that has more to do, without bytes for this part.
  imports.finish(caller, file.part, 1, 1)
  file.free()
  expect(file.home).toEqual(before)
  expect(p.raised).toBe(0)
  // The tag of an earlier call says nothing about one that has succeeded or failed, and it's no part for one that needs something.
  for (const answer of [Answer.DONE, 1, -EBADF, Answer.NEEDS]) {
    area.setInt32(AREA.NEED_FIRST, RESIZE, true)
    let made = 0
    const attempt = (): number => {
      made++
      return answer
    }
    expect(p.parts.through(p.by, attempt, true)).toBe(answer)
    expect(made).toBe(1)
  }
  file.free()
})

inRust(
  "the tag tells a change of size from a disk need, after a need and after a success of 1",
  () => {
    const p = new Program()
    const { area, imports, caller, file } = p
    const cut = (): bigint => p.calls.truncate(caller, file.fd, BigInt(PART - 1), Step.MORE)
    const tagged = (tag: number): number => {
      area.setInt32(AREA.NEED_FIRST, tag, true)
      return imports.need(caller)
    }
    expect(answerOf(cut())).toBe(Answer.NEEDS)
    expect(imports.need(caller)).toBe(file.part)
    expect(tagged(RESIZE)).toBe(NEEDS_RESIZE)
    // Under Busy the same call succeeds, and a step with more to do can leave the tag, too.
    expect(imports.take(caller, file.part)).toBe(Taken.Held)
    expect(tagged(RESIZE)).toBe(NEEDS_RESIZE)
    imports.finish(caller, file.part, 1, 1)
    expect(imports.need(caller)).toBe(NEEDS_RESIZE)
    // The first page of a file, a later one, names, room, a save, the question before, and bytes that were moved.
    for (const tag of [0, 5, -1, -2, -(2 ** 31), -(2 ** 31) + 1, RESIZE - 1])
      expect(tagged(tag)).toBe(0)
    file.free()
  },
)

inRust("an ordinary page that is on the disk is no part", () => {
  const { file } = coldFile()
  const p = new Program(file)
  // A read and a write ask the disk by themselves. This one leaves that to its caller.
  expect(p.calls.mapping_visit(p.caller, file.fd, BigInt(PART), 4, false)).toBe(Answer.NEEDS)
  const page = p.area.getInt32(AREA.NEED_FIRST, true)
  expect(page).toBe(PART / PAGE)
  expect(p.imports.need(p.caller)).toBe(0)
  expect(p.area.getInt32(AREA.NEED_FIRST, true)).toBe(page)
  file.free()
})

inRust(
  "contents that are still in the image are read from there, whatever the last call has noted",
  () => {
    const p = new Program()
    const { file, calls, caller, area } = p
    expect(p.readAt(0, 1)).toBe(Answer.DONE)
    area.setInt32(AREA.NEED_FIRST, RESIZE - 1, true)
    area.setUint32(AREA.NEED_COUNT, file.part, true)
    const fd = file.h.open(LATER)
    expect(fd).toBeGreaterThan(file.fd)
    let made = 0
    const attempt = (): number => {
      made++
      return answerOf(calls.read_at(caller, fd, 0, 8, Step.WHOLE))
    }
    expect(p.parts.through(p.by, attempt, false)).toBe(Answer.DONE)
    expect(p.bytes(8)).toEqual(Array.from(TOOL.subarray(0, 8)))
    expect(made).toBe(1)
    expect(p.requests).toEqual([])
    file.free()
  },
)

inRust("a prepared write keeps its state and bytes through a held turn", () => {
  const p = new Program()
  const { imports, caller, file, core } = p
  const input = Uint8Array.from({ length: core.stage.length }, (_, i) => i % 13)
  core.stage.set(input)
  expect(imports.take(caller, file.part)).toBe(Taken.Held)
  // In the place of `Ready`: the state goes over the start of the stage, and the bytes come back before the write.
  core.stage.fill(0xee, 0, 64)
  core.stage.set(input.subarray(0, 64))
  const reply = p.calls.write(caller, file.fd, 3, 8192, Step.WHOLE | Step.AGAIN)
  expect(answerOf(reply)).toBe(Answer.DONE)
  imports.finish(caller, file.part, answerOf(reply), 1)
  expect(file.home.slice(3, 3 + 8192)).toEqual(input)
  file.free()
})

const CUT_OFF = new Error("no note")
const refused = (): never => {
  throw CUT_OFF
}
/** What `core.whole` does when the kernel's call itself is cut off, which gives back all that the Worker holds. */
const failures = {
  refused: () => refused,
  "cut off":
    ({ core }: Program) =>
    () =>
      core.whole(refused),
}
for (const [how, failure] of Object.entries(failures))
  inRust(
    `a publication that is ${how} tears the program before it gives the part back, once`,
    () => {
      const p = new Program()
      const { core, caller, file, parts } = p
      const before = file.home.slice()
      const order: string[] = []
      const { calls } = parts
      const call = calls.call.bind(calls)
      const { mapping_busy } = core.kernel as Record<string, (...words: number[]) => number>
      const kernel = {
        ...core.kernel,
        mapping_busy: (...words: number[]) => {
          order.push("release")
          return mapping_busy!(...words)
        },
      }
      const watched: typeof call = (name, ...given) => {
        order.push(name)
        // Until now nobody else can have had the part.
        file.busy(Busy.Check)
        return call(name, ...given)
      }
      let raises = 0
      p.beforeRaise = () => {
        raises++
        Object.assign(core, { kernel })
        Object.assign(calls, { call: watched })
        failure(p)()
      }
      expect(() => p.writeAt(1, Uint8Array.of(9))).toThrow(CUT_OFF)
      // `Torn` has given it back, and nobody makes the copy again.
      expect(order).toEqual(["mapping_turn"])
      expect(raises).toBe(1)
      expect(file.home).toEqual(before)
      expect(Array.from(file.marks)).toEqual([0n, 0n, 0n, 0n])
      file.free()
      expect(call("mapping_turn", caller, Turn.Start, 0)).toBe(-EINTR)
      Object.assign(calls, { call })
      expect(p.imports.take(caller, file.part)).toBe(EINTR)
      file.free()
    },
  )

inRust("a read that fails under Busy tears nothing", () => {
  const p = new Program()
  expect(p.imports.take(p.caller, p.file.part)).toBe(Taken.Held)
  p.area.setInt32(AREA.NEED_FIRST, RESIZE - 1, true)
  p.area.setUint32(AREA.NEED_COUNT, p.file.part + 1, true)
  expect(() => p.imports.finish(p.caller, p.file.part, 1, 0)).toThrow("does not belong")
  p.file.free()
  expect(p.parts.calls.call("mapping_turn", p.caller, Turn.Start, 0)).toBe(Answer.DONE)
})

inRust("an exception in the middle of a call gives the part back", () => {
  const p = new Program()
  expect(p.imports.take(p.caller, p.file.part)).toBe(Taken.Held)
  p.core.abandon()
  p.file.free()
  let isRetry = false
  const attempt = (): number => {
    if (isRetry) throw new Error("cut off")
    isRetry = true
    return answerOf(p.calls.read_at(p.caller, p.file.fd, 0, 1, Step.WHOLE))
  }
  expect(() => p.parts.through(p.by, attempt, false)).toThrow("cut off")
  p.file.free()
})

inRust("a thread waits for the delivery and is woken when it has come", async () => {
  const p = new Program()
  p.isHere = false
  const { imports, caller, file } = p
  expect(imports.wait(caller, file.part)).toBe(BLOCK)
  expect(imports.wait(caller, file.part)).toBe(BLOCK)
  expect(p.requests).toEqual([file.part])
  setTimeout(() => {
    p.isHere = true
    p.arrival.resolve(0)
  }, 5)
  expect(await p.until(() => imports.wait(caller, file.part))).toBe(0)
  expect(p.requests).toEqual([file.part])
  file.free()
})

inRust("a part that is gone, refused or late sends the call back to the file", async () => {
  for (const [errno, want] of [
    [EAGAIN, 0],
    [ENOMEM, 0],
    [EIO, EIO],
  ] as const) {
    const p = new Program()
    p.isHere = false
    p.arrival.resolve(errno)
    expect(await p.until(() => p.imports.wait(p.caller, p.file.part))).toBe(want)
  }
  const p = new Program()
  p.file.retire()
  expect(p.imports.wait(p.caller, p.file.part)).toBe(0)
  expect(p.requests).toEqual([])
})

inRust("a thread waits until somebody else is through with the part", async () => {
  const p = new Program()
  const { file, imports, caller } = p
  file.busy(Busy.Take, file.page)
  expect(imports.wait(caller, file.part)).toBe(BLOCK)
  setTimeout(() => file.busy(Busy.Release, file.page), 15)
  expect(await p.until(() => imports.wait(caller, file.part))).toBe(0)
  file.free()
})

inRust("the call of a handler waits for itself, and one that is over leaves nothing", () => {
  const p = new Program()
  const { slot } = p.file.h.task
  p.isHere = false
  expect(p.imports.wait(p.caller, p.file.part)).toBe(BLOCK)
  const mine = p.imports.callOf(slot)
  const back = p.imports.putAside(slot)
  expect(p.imports.callOf(slot)).not.toBe(mine)
  back()
  expect(p.imports.callOf(slot)).toBe(mine)
  p.imports.forget(slot)
  expect(p.imports.callOf(slot)).not.toBe(mine)
})

inRust("the first file call fills the part from the disk, a page at a time", async () => {
  const { file, volume } = coldFile()
  const p = new Program(file)
  let blocks = 0
  const answer = await p.until(() => {
    const now = p.readAt(5 * PAGE, 4)
    if (now === BLOCK) blocks++
    volume.disk.serveLoads()
    return now
  })
  // Each look was for another call here, so the pages of the part came one by one.
  expect(answer).toBe(Answer.DONE)
  expect(p.bytes(4)).toEqual(text("cold"))
  expect(blocks).toBeGreaterThan(1)
  expect(file.snapshot().filled).toBe(PART / PIECE)
  expect(volume.h.world.lockHolder).toBe(0)
})

inRust("a lost disk ends the wait with EIO and leaves the part free", async () => {
  const { file } = coldFile()
  const p = new Program(file)
  file.h.world.store[Head.DISK_GONE] = 1
  expect(await p.until(() => p.imports.wait(p.caller, file.part))).toBe(EIO)
  file.free()
  // The first piece has nothing on the disk.
  expect(file.snapshot(PartState.Ready).filled).toBe(1)
})

inRust("a program is read from home, over the end of the part and from the disk", async () => {
  const { file, volume } = coldFile()
  const p = new Program(file)
  const by = p.by
  const opened = await p.until(() => {
    const found = p.core.openProgram(by.waiter, PATH, by)
    volume.disk.serveLoads()
    if (typeof found === "object") return found.handle
    return found
  })
  expect(opened).toBeGreaterThan(0)
  const into = new Uint8Array(SIZE)
  let at = 0
  while (at < SIZE) {
    const count = await p.until(() => {
      const now = p.core.readProgram(by.waiter, opened, into.subarray(at), at, by)
      if (now === BLOCK) volume.disk.serveLoads()
      return now
    })
    expect(count).toBeGreaterThan(0)
    at += count
    // What a program has stored in home meanwhile counts, too.
    if (at === count) file.home.fill(HOME, count)
  }
  const want = new Uint8Array(SIZE).fill(HOME, AREA.STAGE_BYTES, PART)
  want.set(text(REST), PART)
  expect(into).toEqual(want)
  file.free()
})

inRust("a read ahead waits for the disk and for Busy", async () => {
  const { file, volume } = coldFile()
  const p = new Program(file)
  const mine = p.by
  let facts = p.core.openProgram(mine.waiter, PATH, mine)
  for (let i = 0; facts === BLOCK && i < 9; i++) {
    volume.disk.serveLoads()
    facts = p.core.openProgram(mine.waiter, PATH, mine)
  }
  if (typeof facts !== "object") throw new Error(`not open: ${facts}`)
  const { handle } = facts
  const by = new Unfinished(NO_THREAD)
  const into = new Uint8Array(8)
  const read = (): number => p.core.readProgram(NO_THREAD, handle, into, 5 * PAGE, by)
  expect(read()).toBe(BLOCK)
  let answer = BLOCK
  for (let i = 0; answer === BLOCK && i < 200; i++) {
    volume.disk.serveLoads()
    answer = read()
  }
  expect(answer).toBe(8)
  expect(Array.from(into)).toEqual(text("cold").concat([0, 0, 0, 0]))
  file.busy(Busy.Take, file.page)
  expect(read()).toBe(BLOCK)
  file.busy(Busy.Release, file.page)
  expect(read()).toBe(8)
  file.free()
})

inRust("a read ahead gives up when somebody has the kernel lock, and holds nothing then", () => {
  const p = new Program()
  const { file, core } = p
  const facts = core.openProgram(file.h.task.slot, PATH, p.by)
  if (typeof facts !== "object") throw new Error(`not open: ${facts}`)
  const by = new Unfinished(NO_THREAD)
  const into = new Uint8Array(4)
  const read = (): number => core.readProgram(NO_THREAD, facts.handle, into, 0, by)
  expect(heldOff(file.h, read)).toBe(-EAGAIN)
  file.free()
  expect(read()).toBe(4)
  expect(Array.from(into)).toEqual([HOME, HOME, HOME, HOME])
  file.free()
})

inRust(
  "an open that empties the file clears home, and opens nothing before it has the part",
  async () => {
    const p = new Program()
    const { file, core } = p
    const { slot } = file.h.task
    const by = p.by
    const open = (): number | undefined =>
      core.open(slot, PATH, { ...OPENS, flags: Open.TRUNC }, by)
    const next = file.h.open(PATH)
    expect(file.h.world.five.close(next)).toBe(0)
    file.busy(Busy.Take, file.page)
    expect(open()).toBe(BLOCK)
    expect(file.home[0]).toBe(HOME)
    setTimeout(() => file.busy(Busy.Release, file.page), 5)
    expect(await p.until(() => open()!)).toBe(next)
    expect(file.home.every((byte) => byte === 0)).toBe(true)
    expect(file.h.look(PATH).size).toBe(0)
    expect(Array.from(file.marks)).toEqual([1n, 1n, 1n, 1n])
    file.free()
    expect(file.h.open(PATH)).toBe(next + 1)
  },
)

/** Cut in several steps. Somebody else gets the part as soon as the first one has given it back. `next` is the lowest free descriptor. */
function longToEmpty(): { p: Program; size: number; next: number } {
  const { h, fd } = longFile()
  // More places than one step looks at, with a page in each map of them.
  const size = 2 * STEP_LOOKS * PAGE
  expect(resize(h, fd, size)).toBe(0)
  for (let at = size - PAGE; at > SIZE; at -= PAGE_WORDS * PAGE)
    expect(writeAt(h, fd, at, fillText(h, REST))).toBe(0)
  const p = new Program(new File(h, fd))
  const { file, core } = p
  file.run(Pages.Load)
  file.home.fill(HOME)
  const next = h.open(PATH)
  expect(h.world.five.close(next)).toBe(0)
  const { kernel } = core
  const { mapping_busy } = kernel as Record<string, (...words: number[]) => number>
  const taken = (...words: number[]): number => {
    Object.assign(core, { kernel })
    const answer = mapping_busy!(...words)
    file.busy(Busy.Take, file.page)
    return answer
  }
  Object.assign(core, { kernel: { ...kernel, mapping_busy: taken } })
  return { p, size, next }
}

inRust(
  "an open that empties a long file in steps waits between them with its descriptor",
  async () => {
    const { p, size, next } = longToEmpty()
    const { file, core, by } = p
    const { h } = file
    const { slot } = h.task
    const open = (): number | undefined =>
      core.open(slot, PATH, { ...OPENS, flags: Open.TRUNC }, by)
    expect(open()).toBe(BLOCK)
    const left = h.look(PATH).size
    expect(left).toBeGreaterThan(PART)
    expect(left).toBeLessThan(size)
    expect(file.home[0]).toBe(HOME)
    setTimeout(() => file.busy(Busy.Release, file.page), 5)
    expect(await p.until(() => open()!)).toBe(next)
    expect(h.look(PATH).size).toBe(0)
    expect(file.home.every((byte) => byte === 0)).toBe(true)
    file.free()
    expect(h.open(PATH)).toBe(next + 1)
  },
)

/** As `cmd > file` is made. */
const EMPTIES = {
  kind: FileActionKind.OPEN,
  path: PATH,
  oflags: LibcOpen.WRITE | (Open.TRUNC << LibcOpen.OFLAGS_SHIFT),
  mode: 0o600,
} as const
for (const [where, further] of [
  ["the number that it gets", 0],
  ["another number", 3],
  ["the number of another file, when no other one is left", -1],
] as const) {
  inRust(`a child whose output empties a long mapped file waits for it, at ${where}`, async () => {
    const { p, next } = longToEmpty()
    const { file, by } = p
    const { h } = file
    const { kernel, calls } = h.world
    const same = { beginsSession: false, group: undefined, mask: undefined, defaults: 0 }
    const slot = kernel.core!.spawnChild(h.task.slot, same)
    expect(slot).toBeGreaterThan(0)
    const child = makeTask(slot, kernel.proc(slot, P.Pid))
    const fd = next + further
    if (further < 0) {
      const all = BigInt(next)
      as(h, child, () => expect(setLimits(h, Resource.DESCRIPTORS, [all, all])).toBe(0))
    }
    const act = (): number => actIn(calls, child, { ...EMPTIES, fd }, by)
    expect(act()).toBe(BLOCK)
    expect(h.look(PATH).size).toBeGreaterThan(PART)
    setTimeout(() => file.busy(Busy.Release, file.page), 5)
    expect(await p.until(act)).toBe(fd)
    expect(h.look(PATH).size).toBe(0)
    expect(file.home.every((byte) => byte === 0)).toBe(true)
    expect(kernel.file(slot, fd)).toBeGreaterThan(0)
    if (further !== 0) expect(kernel.file(slot, next)).toBeLessThanOrEqual(0)
    file.free()
  })
}

inRust("a wait that nobody goes on with holds nothing and does nothing", async () => {
  const p = new Program()
  p.isHere = false
  expect(p.readAt(0, 1)).toBe(BLOCK)
  p.isHere = true
  p.arrival.resolve(0)
  await tick()
  p.file.free()
  expect(p.file.brings[0]).toBe(0n)
})

inRust("the size, the rights and the descriptor are looked at again after a wait", () => {
  const p = new Program()
  const { file, calls, caller } = p
  p.isHere = false
  expect(p.readAt(PART - 2, 8)).toBe(BLOCK)
  p.isHere = true
  const cut = (): number => answerOf(calls.truncate(caller, file.fd, BigInt(PART - 1), Step.WHOLE))
  expect(p.parts.through(p.by, cut, true)).toBe(Answer.DONE)
  expect(p.readAt(PART - 2, 8)).toBe(Answer.DONE)
  expect(p.moved).toBe(1)
  expect(file.h.world.five.close(file.fd)).toBe(0)
  expect(p.readAt(PART - 2, 8)).toBe(-EBADF)
  file.free()
})
