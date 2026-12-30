/** Which threads of a memory group count as in, when one of them ends or is lost, and what an exchange may take from that. */
import { expect } from "bun:test"
import { Errno, M, P, THREAD_OVER } from "../core.ts"
import {
  Counted,
  COUNTED_IN,
  inRust,
  isChecked,
  LIVING,
  LOST,
  recordOf,
  Scene,
  STARTING_TURN,
} from "./mapping-group.ts"
import { Turn } from "./mapping-table.ts"
import { FIRST, SECOND } from "./memory-groups/workers.ts"

const MOST_STEPS = 2000
const LAST_TURN = 0xffffffff
const HALF_A_CYCLE = 2 ** 31
const later = (turn: number, by: number): number => (turn + by) >>> 0
/** The counts with `now` threads in the turn, and `next` in the one behind it. */
const counted = (turn: number, now: number, next: number): [number, number] =>
  turn % 2 === 0 ? [now, next] : [next, now]
const members = [LIVING, LOST]
/** Each count has to be the number of threads whose row says so. */
function expectAgreement(scene: Scene): void {
  const countOf = (side: number): number =>
    members.filter((slot) => recordOf(scene, slot) === side).length
  expect([countOf(Counted.Even), countOf(Counted.Odd)]).toEqual(scene.counts.slice())
}

for (const turn of [STARTING_TURN, STARTING_TURN + 1, LAST_TURN]) {
  inRust(`a lost thread leaves turn ${turn} once it has stopped, and turns go on`, () => {
    const scene = new Scene({ turn })
    expect(scene.enter(LIVING)).toBe(turn)
    expect(scene.enter(LOST)).toBe(turn)
    scene.condemn()
    expect(scene.counts).toEqual(counted(turn, 2, 0))
    scene.turn(LIVING, Turn.Out, turn)
    expect(scene.since(LIVING)).toBe(turn)
    expect(scene.enter(LIVING)).toBe(later(turn, 1))
    expect(scene.counts).toEqual(counted(turn, 1, 1))
    scene.bury()
    expect(scene.counts).toEqual(counted(turn, 0, 1))
    scene.turn(LIVING, Turn.Out, later(turn, 1))
    expect(scene.since(LIVING)).toBe(later(turn, 2))
    expect(scene.since(LIVING)).toBe(later(turn, 3))
  })
}

inRust("a Worker that ends by itself takes its thread out of the turn", () => {
  const scene = new Scene()
  scene.enter(LIVING)
  scene.enter(LOST)
  scene.bury()
  expect(scene.counts).toEqual([1, 0])
  expect(scene.its(M.Torn)).toBe(0)
})

inRust("two living threads stay in when a third one is lost", () => {
  const scene = new Scene()
  const third = scene.join(FIRST)
  for (const slot of [LIVING, LOST, third]) scene.enter(slot)
  scene.condemn()
  scene.bury()
  expect(scene.counts).toEqual([2, 0])
  scene.turn(LIVING, Turn.Out, STARTING_TURN)
  expect(scene.since(LIVING)).toBe(STARTING_TURN)
  scene.turn(third, Turn.Out, STARTING_TURN)
  expect(scene.counts).toEqual([0, 0])
})

inRust("a thread that was out when it was lost changes no count", () => {
  const scene = new Scene()
  scene.enter(LIVING)
  scene.enter(LOST)
  scene.turn(LOST, Turn.Out, STARTING_TURN)
  scene.condemn()
  scene.bury()
  expect(scene.counts).toEqual([1, 0])
})

inRust("a member that ends while it is in leaves the turn", () => {
  const scene = new Scene()
  scene.enter(LIVING)
  scene.enter(LOST)
  scene.end(LOST)
  expect(scene.counts).toEqual([1, 0])
})

inRust("a member with a runner stays in the turn until that has stopped", () => {
  const scene = new Scene()
  const runner = scene.runner(LOST)
  scene.enter(LIVING)
  scene.enter(LOST)
  scene.end(LOST)
  expect(scene.counts).toEqual([2, 0])
  scene.runnerGone(runner)
  expect(scene.counts).toEqual([1, 0])
})

inRust("a thread can only go out of the turn that it is in", () => {
  const scene = new Scene()
  scene.enter(LIVING)
  const [calls, caller] = scene.by(LOST)
  expect(calls.mapping_turn(caller, Turn.Out, STARTING_TURN)).toBe(-Errno.INVAL)
  expect(scene.counts).toEqual([1, 0])
})

inRust("a thread can't go in twice", () => {
  const scene = new Scene()
  scene.enter(LIVING)
  const [calls, caller] = scene.by(LIVING)
  expect(calls.mapping_turn(caller, Turn.In, 0)).toBe(-Errno.INVAL)
  expect(scene.counts).toEqual([1, 0])
})

inRust("a row that says in from an earlier use begins out", () => {
  const scene = new Scene({ members: 1 })
  const next = scene.join(SECOND)
  scene.end(next)
  scene.enter(LIVING)
  scene.workers.put(next, COUNTED_IN, Counted.Even)
  expect(scene.join(SECOND)).toBe(next)
  expect(recordOf(scene, next)).toBe(Counted.Out)
  scene.condemn()
  scene.bury()
  expect(scene.counts).toEqual([1, 0])
})

/** Stops the Worker of the lost member before each store of `act`, then buries it. */
function stopMember(prepare: (scene: Scene) => void, act: (scene: Scene) => void): number {
  const scene = new Scene()
  scene.enter(LIVING)
  prepare(scene)
  const before = scene.words.slice()
  for (let step = 0; step < MOST_STEPS; step++) {
    scene.words.set(before)
    const stopped = scene.workers.stopAt(step, () => act(scene))
    scene.workers.repair(SECOND)
    expectAgreement(scene)
    scene.condemn()
    scene.bury()
    expect(scene.counts).toEqual([1, 0])
    if (!stopped) return step
  }
  throw new Error("the call has no end")
}

inRust("going in is whole or undone wherever its Worker stops", () => {
  const steps = stopMember(
    () => {},
    (scene) => void scene.enter(LOST),
  )
  if (isChecked) expect(steps).toBeGreaterThan(0)
})

inRust("going out is whole or undone wherever its Worker stops", () => {
  const steps = stopMember(
    (scene) => void scene.enter(LOST),
    (scene) => void scene.turn(LOST, Turn.Out, STARTING_TURN),
  )
  if (isChecked) expect(steps).toBeGreaterThan(0)
})

inRust("two processes with one thread each keep a mapping one turn behind", () => {
  const scene = new Scene()
  const map = scene.map()
  for (const slot of [LIVING, LOST]) expect(scene.of(slot, P.LastThread)).toBe(0)
  expect(scene.enter(LIVING)).toBe(2)
  expect(scene.since(LOST)).toBe(2)
  expect(scene.enter(LOST)).toBe(3)
  scene.exchangeAt(3, map)
  expect(scene.publish(LIVING, map, 3)).toBe(0)
  expect(scene.broughtOf(map)).toBe(2)
  expect(scene.publish(LIVING, map, 2)).toBe(0)
  expect(scene.broughtOf(map)).toBe(2)
})

/** A process with one thread that is about to exchange, with 3 as the turn that it has seen. */
function alone(): readonly [Scene, number] {
  const scene = new Scene({ isGroup: false })
  const map = scene.map()
  expect(scene.enter(LIVING)).toBe(2)
  scene.exchangeAt(3, map)
  expect(scene.publish(LIVING, map, 3)).toBe(0)
  return [scene, map]
}

inRust("a process alone in its memory keeps a mapping at the turn that it has seen", () => {
  const [scene, map] = alone()
  expect(scene.broughtOf(map)).toBe(3)
})

inRust("an exchange with an older turn doesn't take a mapping back", () => {
  const [scene, map] = alone()
  expect(scene.publish(LIVING, map, 2)).toBe(0)
  expect(scene.broughtOf(map)).toBe(3)
})

inRust("a turn from half a cycle ago is no error and changes nothing", () => {
  const [scene, map] = alone()
  expect(scene.publish(LIVING, map, later(3, HALF_A_CYCLE))).toBe(0)
  expect(scene.broughtOf(map)).toBe(3)
})

/** A program with two threads that are both in. The number of the second one's row. */
function twoThreads(): readonly [Scene, number] {
  const scene = new Scene({ isGroup: false })
  expect(scene.thread(LIVING)).toBe(2)
  const second = scene.of(LIVING, P.NextThread) - 1
  for (const slot of [LIVING, second]) expect(scene.enter(slot)).toBe(STARTING_TURN)
  expect(scene.counts).toEqual([2, 0])
  return [scene, second]
}

for (const isFirst of [true, false]) {
  const name = isFirst ? "first" : "second"
  inRust(
    `the ${name} thread of a program leaves the turn when it ends and the other goes on`,
    () => {
      const [scene, second] = twoThreads()
      const [leaves, stays] = isFirst ? [LIVING, second] : [second, LIVING]
      scene.end(leaves, THREAD_OVER)
      expect(scene.counts).toEqual([1, 0])
      scene.turn(stays, Turn.Out, STARTING_TURN)
      expect(scene.since(stays)).toBe(STARTING_TURN + 1)
      expect(scene.since(stays)).toBe(STARTING_TURN + 2)
    },
  )
}
