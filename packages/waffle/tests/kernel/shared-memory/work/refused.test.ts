/** An exchange inside a call that waits for a buffer which never comes. */
import "../../../../kernel/core-install.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { clearSeat } from "../../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { Signal } from "../../../../kernel/abi/wire.ts"
import { MemoryMap } from "../../../../kernel/tables/regions.ts"
import { MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { locked, settled } from "../../../../kernel/shared-memory/work/waiting.ts"
import { Errno, M, P, signaled } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { Operation, PAGE, PAGES } from "../../core/mapping-fixture.ts"
import { giveMemory } from "../../given-memory.ts"
import { endProcess, programTask } from "../../processes.ts"
import { chooseForFile } from "../../scene.ts"
import { type Program, System, turn, until } from "./system.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "/open/mapped"
const BASE = 2 * PAGE
const TWIN = 9 * PAGE
const MARK = 0xa5
/** So often a request says that somebody has to look again. */
const LOOKS = 3
/** Of a thread whose page does not answer. */
const MANY_LOOKS = 5
/** Another request would mean that it waits for ever. */
const MOST_REQUESTS = 20
const OTHER = "/open/other"
const second = { copy: 5 * PAGE, twin: 13 * PAGE, capacity: PAGE }
const fresh = { copy: BASE, twin: TWIN, capacity: PAGE }
const TOUCHES = {
  unmap: { op: Operation.Unmap, length: 0, prot: 0, old: BASE, oldLength: PAGE },
  sync: { op: Operation.Sync, length: 0, prot: 0, old: BASE, oldLength: PAGE },
} as const

let system: System
afterEach(() => system.page.leave()(true))

interface Scene {
  readonly a: Program
  readonly map: number
  readonly requests: number[]
  /** What the page answers to the next requests. The buffer is there when nobody answers any more. */
  answer: ((part: number) => number | undefined) | undefined
}
/** A program with one mapping, whose exchange can't find the buffer while `answer` is there. */
async function begin(): Promise<Scene> {
  system = new System()
  system.world.root.put(PATH, new Uint8Array(PAGE).fill(1), 0o666)
  const a = system.program()
  expect(await a.request({ ...fresh, fd: a.open(PATH) })).toBe(0)
  const [map] = a.maps
  const scene: Scene = { a, map: map!, requests: [], answer: undefined }
  a.hooks.request = async (part) => {
    scene.requests.push(part)
    if (scene.requests.length > MOST_REQUESTS) throw new Error("It asks again and again")
    await turn()
    return scene.answer?.(part) ?? 0
  }
  a.before = function* () {
    while (scene.answer) yield { part: a.field(map!, MemoryMap.Part) }
  }
  a.bytes[BASE] = MARK
  return scene
}
function isUnchanged({ a, map }: Scene): void {
  expect(a.maps).toEqual([map])
  expect(a.field(map, MemoryMap.Count)).toBe(1)
  expect(a.field(map, MemoryMap.Flags) & MapFlag.Changing).toBe(0)
  expect(a.bytes[BASE]).toBe(MARK)
}

for (const [name, touch] of Object.entries(TOUCHES)) {
  for (const errno of [Errno.IO, Errno.NOMEM]) {
    inRust(
      `${name} answers ${errno} when the buffer never comes, and can be tried again`,
      async () => {
        const scene = await begin()
        const { a, map, requests } = scene
        const part = a.field(map, MemoryMap.Part)
        scene.answer = () => errno
        expect(await a.request(touch)).toBe(errno)
        expect(requests).toEqual([part])
        expect(a.saved).toEqual([])
        expect(a.sweeps).toBe(1)
        isUnchanged(scene)
        scene.answer = undefined
        expect(await a.request(touch)).toBe(0)
        expect(requests).toEqual([part])
        expect(a.maps).toEqual(name === "unmap" ? [] : [map])
        if (name === "sync") expect(await a.unmap(BASE)).toBe(0)
        await system.isEmpty()
      },
    )
  }

  inRust(`${name} looks again when the page says so`, async () => {
    const scene = await begin()
    const { a, requests } = scene
    scene.answer = () => {
      if (requests.length < LOOKS) return Errno.AGAIN
      scene.answer = undefined
      return 0
    }
    expect(await a.request(touch)).toBe(0)
    expect(requests).toHaveLength(LOOKS)
  })
}

/** The page is over, or its answer is lost. */
const never = (): Promise<number> => new Promise(() => {})
/** What the thread's real turns do with a memory that nobody can trust any more. */
const torn = new Error("Its memory is torn")
const TORN = 1

inRust("a memory that is torn ends the wait for a page that never answers", async () => {
  const scene = await begin()
  const { a, map } = scene
  const { kernel, words } = a.world
  const { slot } = a.seat.proc
  a.hooks.request = never
  a.before = function* () {
    for (;;) {
      const found = locked(a.core, () => a.calls.call("mapping_find", a.caller, BASE, PAGE))
      if (found === -Errno.INTR) throw torn
      yield { part: a.field(map, MemoryMap.Part) }
    }
  }
  const { sleeps } = a
  const asked = a.request(TOUCHES.unmap).catch((error: unknown) => error)
  await until(() => a.sleeps > sleeps)
  const wakes = kernel.proc(slot, P.Wake)
  Atomics.store(words, a.memoryWord(M.Torn), TORN)
  expect(await asked).toBe(torn)
  expect(kernel.proc(slot, P.Wake)).toBe(wakes)
})

inRust("the same for a new mapping, which is not made", async () => {
  const scene = await begin()
  const { a, map } = scene
  const { kernel, words } = a.world
  const { slot } = a.seat.proc
  const requests: number[] = []
  a.hooks.request = (part) => {
    requests.push(part)
    return never()
  }
  a.world.root.put(OTHER, new Uint8Array(PAGE).fill(2), 0o666)
  const { sleeps } = a
  const asked = a.request({ ...second, fd: a.open(OTHER) })
  await until(() => a.sleeps > sleeps + MANY_LOOKS)
  expect(requests).toHaveLength(1)
  const wakes = kernel.proc(slot, P.Wake)
  Atomics.store(words, a.memoryWord(M.Torn), TORN)
  expect(await asked).toBe(Errno.INTR)
  expect(kernel.proc(slot, P.Wake)).toBe(wakes)
  expect(a.field(map, MemoryMap.Flags) & MapFlag.Filled).toBe(MapFlag.Filled)
})

for (const isLost of [false, true])
  inRust(
    `a page is asked once in many looks, and the buffer comes ${isLost ? "without its answer" : "with its answer"}`,
    async () => {
      const scene = await begin()
      const { a, map } = scene
      const { kernel } = a.world
      const { slot } = a.seat.proc
      const answer = Promise.withResolvers<number>()
      const requests: number[] = []
      a.hooks.request = (part) => {
        requests.push(part)
        return answer.promise
      }
      scene.answer = () => undefined
      const { sleeps } = a
      const asked = a.request(TOUCHES.unmap)
      await until(() => a.sleeps > sleeps + MANY_LOOKS)
      const wakes = kernel.proc(slot, P.Wake)
      const part = a.field(map, MemoryMap.Part)
      scene.answer = undefined
      if (!isLost) answer.resolve(0)
      expect(await asked).toBe(0)
      expect(requests).toEqual([part])
      // However often it has looked.
      expect(kernel.proc(slot, P.Wake) - wakes).toBe(isLost ? 0 : 1)
      expect(a.maps).toEqual([])
      await system.isEmpty()
    },
  )

inRust("an answer that comes after its buffer does not end a later wait of the call", async () => {
  const scene = await begin()
  const { a, map } = scene
  const answer = Promise.withResolvers<number>()
  const later = Promise.withResolvers<void>()
  let isLater = false
  a.hooks.request = () => answer.promise
  scene.answer = () => undefined
  a.before = function* () {
    while (scene.answer) yield { part: a.field(map, MemoryMap.Part) }
    isLater = true
    yield* settled(later.promise)
  }
  const { sleeps } = a
  const asked = a.request(TOUCHES.unmap)
  await until(() => a.sleeps > sleeps)
  scene.answer = undefined
  await until(() => isLater)
  answer.resolve(Errno.IO)
  await turn()
  later.resolve()
  expect(await asked).toBe(0)
  expect(a.maps).toEqual([])
})

inRust("the wait of a program that has left does not end the next one's call", async () => {
  const scene = await begin()
  const { a } = scene
  const { kernel } = a.world
  const { proc } = a.seat
  const late = Promise.withResolvers<number>()
  scene.answer = () => Errno.IO
  a.hooks.request = () => late.promise
  const { sleeps } = a
  const left = a.request(TOUCHES.unmap).catch((error: unknown) => error)
  await until(() => a.sleeps > sleeps)
  a.world.signals.kill(proc.pid, Signal.KILL)
  expect(await left).toBe(LEAVE)
  late.resolve(Errno.IO)
  await turn()
  clearSeat(a.seat)
  endProcess(kernel, proc.slot, signaled(Signal.KILL))
  system.sweep(a.world)
  const next = programTask(kernel)
  a.world.tasks.push(next)
  a.core.setMemoryPages(giveMemory(kernel, next.slot, PAGES, PAGES), PAGES)
  a.enter(next)
  delete a.hooks.request
  scene.answer = undefined
  expect(await a.request({ ...fresh, fd: a.open(PATH) })).toBe(0)
  expect(await a.unmap(BASE)).toBe(0)
  await system.isEmpty()
})
