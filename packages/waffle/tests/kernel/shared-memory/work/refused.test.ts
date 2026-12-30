/** An exchange inside a call that waits for a buffer which never comes. */
import "../../../../kernel/core-install.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { clearSeat } from "../../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { Signal } from "../../../../kernel/abi/wire.ts"
import { MemoryMap } from "../../../../kernel/core/regions.ts"
import { MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { Errno, signaled } from "../../core.ts"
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
/** Another request would mean that it waits for ever. */
const MOST_REQUESTS = 20
const fresh = { copy: BASE, twin: TWIN, capacity: PAGE }
const TOUCHES = {
  unmap: { op: Operation.Unmap, length: 0, prot: 0, old: BASE, oldLength: PAGE },
  sync: { op: Operation.Sync, length: 0, prot: 0, old: BASE, oldLength: PAGE },
} as const

let system: System
afterEach(() => system.page.end(true))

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
  kernel.kill(proc.pid, Signal.KILL)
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
