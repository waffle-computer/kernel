/** A thread stays in its turn while the mapping work of its call sleeps. Its siblings go on, and
 * turns move again once it is back. */
import "../../../../kernel/core-install.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { Signal } from "../../../../kernel/abi/wire.ts"
import { MemoryMap } from "../../../../kernel/core/regions.ts"
import { MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { settled } from "../../../../kernel/shared-memory/work/waiting.ts"
import { Errno, M } from "../../../../kernel/tables/layout.ts"
import { Disposition } from "../../../../kernel/tables/process.ts"
import { Core } from "../../core/builds.ts"
import { Operation, PAGE } from "../../core/mapping-fixture.ts"
import { chooseForFile } from "../../scene.ts"
import { type Program, System, turn, until } from "./system.ts"
import { asleep, BASE, call, mapped, run, type Thread, threadsOf } from "./threads.ts"
import type { Turns } from "./turns.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "/open/mapped"
const OTHER_BASE = 4 * PAGE
const OTHER_TWIN = 12 * PAGE
/** The peer stores this far behind what the program stores. */
const ANSWERS = 40_000
const ROUNDS = 6
const HANDLER_RAN = 1
const second = { offset: PAGE, copy: OTHER_BASE, twin: OTHER_TWIN, capacity: PAGE }
const touch = { length: 0, prot: 0, old: BASE, oldLength: PAGE }

let system: System
afterEach(() => system.page.end(true))

interface Scene {
  /** Its call sleeps. */
  readonly a: Program
  readonly turns: Turns
  readonly sibling: Thread
  readonly peer: Thread
  readonly fd: number
  /** What `turns` was told to do. */
  readonly done: string[]
  readonly wait: PromiseWithResolvers<number>
}
function noted(turns: Turns, done: string[]): Turns {
  const note = <T>(name: string, value: T): T => {
    done.push(name)
    return value
  }
  return {
    start: () => note("start", turns.start()),
    leave: () => note("leave", turns.leave()),
    before: () => note("before", turns.before()),
    after: () => note("after", turns.after()),
    fill: (map, file) => turns.fill(map, file),
  }
}
async function begin(): Promise<Scene> {
  system = new System()
  system.world.root.put(PATH, new Uint8Array(2 * PAGE).fill(1), 0o666)
  const threads = threadsOf(system)
  const { program: a } = threads.a
  const done: string[] = []
  const turns = noted(threads.a.turns, done)
  a.before = () => turns.before()
  const fd = await mapped(threads, PATH)
  const wait = Promise.withResolvers<number>()
  return { ...threads, a, turns, fd, done, wait }
}
const word = (program: Program, field: M): number => program.world.words[program.memoryWord(field)]!
/** How many threads of this program count as able to store. */
const inside = (program: Program): number => word(program, M.In) + word(program, M.InNext)

/** Each store has a value of its own. */
let stored = 0
const nextValue = (): number => ++stored % 256
/** Nobody has to wait for the thread that sleeps, and stores arrive in both directions. */
function othersGoOn({ a, sibling, peer }: Scene): void {
  const before = word(a, M.Turn)
  for (let round = 1; round <= ROUNDS; round++) {
    const sent = nextValue()
    sibling.program.bytes[BASE + round] = sent
    call(sibling)
    call(peer)
    expect(peer.program.bytes[BASE + round]).toBe(sent)
    const answer = nextValue()
    peer.program.bytes[BASE + ANSWERS + round] = answer
    call(peer)
    call(sibling)
    expect(sibling.program.bytes[BASE + ANSWERS + round]).toBe(answer)
  }
  // Only two turns can be in at the same time, and the thread that sleeps is still in one.
  expect((word(a, M.Turn) - before) >>> 0).toBeLessThanOrEqual(1)
  expect(inside(a)).toBe(2)
}
function turnsMove({ a, turns, sibling }: Scene): void {
  const before = word(a, M.Turn)
  for (let round = 0; round < ROUNDS; round++) {
    call({ turns })
    call(sibling)
  }
  expect((word(a, M.Turn) - before) >>> 0).toBeGreaterThanOrEqual(ROUNDS)
}

interface Waiting {
  /** Makes the call that will sleep. */
  ask(scene: Scene): Promise<number>
  /** What the thread does with its turns until the wait is over, and then until the end of the call. */
  readonly does: readonly string[]
  readonly again: readonly string[]
}
/** The buffer comes when the wait is over, or not at all. */
function holdMail({ a, wait }: Scene): void {
  const local = system.buffers.get(a.world)!
  system.held = []
  a.hooks.request = async (part) => (await wait.promise) || local.request(part)
}
const newMapping: Waiting = {
  does: [],
  again: [],
  ask(scene) {
    holdMail(scene)
    return scene.a.request({ ...second, fd: scene.fd })
  },
}
const askFor: Readonly<Record<string, Waiting>> = {
  "a new mapping": newMapping,
  "an exchange": {
    does: ["before"],
    // Nothing may wait between the last exchange and the end of the mapping.
    again: ["before"],
    async ask(scene) {
      const { a, sibling, fd } = scene
      system.heldFor = a.world
      holdMail(scene)
      // This one is in the memory of both threads, and only the sibling's Worker has the buffer.
      expect(await sibling.program.request({ ...second, fd })).toBe(0)
      return a.request({ ...touch, op: Operation.Unmap })
    },
  },
  "a save": {
    does: ["before"],
    again: [],
    ask({ a, wait }) {
      a.save = () => settled(wait.promise)
      return a.request({ ...touch, op: Operation.Sync })
    },
  },
}

const isIdle = (program: Program): boolean =>
  program.maps.every((map) => (program.field(map, MemoryMap.Flags) & MapFlag.Changing) === 0)

/** Both threads end. Each has been counted once, so nothing is left. */
function allLeave({ a, turns, sibling }: Scene): void {
  expect(inside(a)).toBe(2)
  turns.leave()
  expect(inside(a)).toBe(1)
  sibling.turns.leave()
  expect(inside(a)).toBe(0)
  expect(() => turns.leave()).toThrow()
  expect(inside(a)).toBe(0)
}

for (const [name, waiting] of Object.entries(askFor)) {
  for (const errno of [0, Errno.IO]) {
    inRust(`a thread that waits for ${name} stays in, and comes back with ${errno}`, async () => {
      const scene = await begin()
      const { a, done, wait } = scene
      done.length = 0
      const { asked } = await asleep(a, () => waiting.ask(scene))
      expect(inside(a)).toBe(2)
      othersGoOn(scene)
      await turn()
      othersGoOn(scene)
      if (errno === 0) system.letGo()
      wait.resolve(errno)
      expect(await asked).toBe(errno)
      expect(done).toEqual(waiting.does.concat(errno === 0 ? waiting.again : []))
      expect(inside(a)).toBe(2)
      expect(isIdle(a)).toBe(true)
      delete a.hooks.request
      system.letGo()
      run(scene.turns.after())
      turnsMove(scene)
      allLeave(scene)
      call(scene.peer)
      expect(system.errors).toEqual([])
    })
  }

  inRust(`a program that is ended while it waits for ${name} leaves once`, async () => {
    const scene = await begin()
    const { a, done, wait } = scene
    done.length = 0
    const { asked } = await asleep(a, () => waiting.ask(scene))
    othersGoOn(scene)
    a.world.kernel.kill(a.seat.proc.pid, Signal.KILL)
    await expect(asked).rejects.toBe(LEAVE)
    wait.resolve(0)
    system.letGo()
    await turn()
    expect(done).toEqual(waiting.does.slice())
    allLeave(scene)
    call(scene.peer)
  })
}

inRust("a handler waits until the mapping work is over", async () => {
  const scene = await begin()
  const { a, done, wait } = scene
  const { calls, kernel } = a.world
  const { proc } = a.seat
  let handled = 0
  a.seat.dispatch = () => {
    handled++
    kernel.claimSignal(proc.slot)
    return HANDLER_RAN
  }
  kernel.dispose(proc.slot, Signal.INT, Disposition.Handle, false)
  done.length = 0
  const { asked } = await asleep(a, () => newMapping.ask(scene))
  const { sleeps } = a
  kernel.kill(proc.pid, Signal.INT)
  await until(() => a.sleeps > sleeps)
  expect(calls.deliverable(proc)).toBe(true)
  othersGoOn(scene)
  system.letGo()
  wait.resolve(0)
  expect(await asked).toBe(0)
  expect([handled, done]).toEqual([0, []])
  expect(calls.deliverable(proc)).toBe(true)
  turnsMove(scene)
  allLeave(scene)
})
