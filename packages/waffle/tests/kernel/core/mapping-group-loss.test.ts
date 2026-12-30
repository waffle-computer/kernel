/** A member of a memory group is lost while another one maps its first file, or has one mapped. */
import { expect } from "bun:test"
import { Step } from "../../../kernel/core/shared-numbers.ts"
import { Errno, M, P, Signal } from "../../../kernel/tables/layout.ts"
import {
  expectClosed,
  expectOpened,
  expectWait,
  inRust,
  isRunning,
  LIVING,
  LOST,
  Scene,
} from "./mapping-group.ts"
import { Busy } from "./mapping-table.ts"
import { FIRST, SECOND } from "./memory-groups/workers.ts"

const UNRELATED = 2
const WORD = 4096

inRust("the first mapping waits for a lost member and then succeeds", () => {
  const scene = new Scene()
  scene.condemn()
  const wake = expectClosed(scene)
  scene.bury()
  expectOpened(scene, wake)
})

inRust("the first mapping after the burial of a lost member succeeds", () => {
  const scene = new Scene()
  scene.condemn()
  scene.bury()
  scene.map()
  expect(scene.its(M.Torn)).toBe(0)
})

inRust("a mapped program in the lost Worker does not tear the memory of an unmapped group", () => {
  const scene = new Scene()
  scene.addMapped(UNRELATED)
  scene.condemn()
  expect(isRunning(scene, LOST)).toBe(true)
  expect(isRunning(scene, UNRELATED)).toBe(true)
  const attached = scene.attach()
  scene.bury()
  expect(isRunning(scene, UNRELATED)).toBe(false)
  expect(scene.its(M.Torn)).toBe(0)
  expect(attached).toBe(-Errno.AGAIN)
  scene.map()
})

inRust("a member that is lost between the two admission calls sends the second one back", () => {
  const scene = new Scene()
  expect(scene.size()).toBe(0)
  scene.condemn()
  const before = scene.mappings
  expect(scene.attach()).toBe(-Errno.AGAIN)
  expect(scene.mappings).toEqual(before)
  const wake = expectClosed(scene)
  scene.bury()
  expectOpened(scene, wake)
})

inRust("a mapped group is torn at once, and Busy stays until its member has stopped", () => {
  const scene = new Scene()
  const map = scene.map()
  const part = scene.partOf(map)
  scene.share(part, SECOND)
  scene.enter(LIVING)
  scene.enter(LOST)
  const [lost, agent] = scene.by(LOST)
  expect(lost.mapping_busy(agent, part, Busy.Take)).toBe(0)
  scene.condemn()
  expect(scene.its(M.Torn)).toBe(1)
  expect(scene.busyOf(part)).toBe(SECOND + 1)
  expect(scene.counts).toEqual([2, 0])
  const [calls, caller] = scene.by(LIVING)
  expect(calls.mapping_next(caller, 0)).toBe(-Errno.INTR)
  expect(scene.wait()[0]).toBe(-Errno.INTR)
  scene.bury()
  expect(scene.its(M.Torn)).toBe(1)
  expect(scene.busyOf(part)).toBe(0)
  expect(scene.counts).toEqual([1, 0])
})

inRust("a mapping that is attached but not filled counts as mapped at the loss", () => {
  const scene = new Scene()
  expect(scene.attach()).toBeGreaterThan(0)
  scene.condemn()
  expect(scene.its(M.Torn)).toBe(1)
  scene.bury()
  expect(scene.its(M.Torn)).toBe(1)
})

inRust("a last unmap between loss and burial leaves the memory torn", () => {
  const scene = new Scene()
  const map = scene.map()
  scene.condemn()
  // A torn memory may refuse this, and then the mapping stays until its last member ends.
  if (scene.beginUnmap() === map) scene.finishUnmap(map)
  scene.bury()
  expect(scene.its(M.Torn)).toBe(1)
})

inRust("a last unmap that had begun before the loss leaves the memory torn", () => {
  const scene = new Scene()
  const map = scene.map()
  expect(scene.beginUnmap()).toBe(map)
  scene.condemn()
  scene.finishUnmap(map)
  scene.bury()
  expect(scene.its(M.Torn)).toBe(1)
})

inRust("a Worker that ends by itself tears a mapped group", () => {
  const scene = new Scene()
  scene.map()
  scene.bury()
  expect(scene.its(M.Torn)).toBe(1)
})

inRust("a member that is over keeps the first mapping back until its runner has stopped", () => {
  const scene = new Scene()
  const runner = scene.runner(LOST)
  scene.end(LOST)
  const wake = expectClosed(scene)
  scene.runnerGone(runner)
  expectOpened(scene, wake)
})

inRust("a signal wakes whoever waits with a first mapping", () => {
  const scene = new Scene({ members: 1 })
  const sender = scene.join(FIRST)
  scene.join(SECOND)
  scene.condemn()
  const wake = expectClosed(scene)
  const [calls, caller] = scene.by(sender)
  expect(calls.kill(caller, scene.of(LIVING, P.Pid), Signal.INT)).toBe(0)
  expect(expectWait(scene, Step.AGAIN)).not.toBe(wake)
})

inRust("the last living member can end while its first mapping waits", () => {
  const scene = new Scene()
  scene.condemn()
  expectClosed(scene)
  scene.end(LIVING)
  scene.bury()
  expect(scene.its(M.Maps)).toBe(0)
  expect(scene.its(M.Torn)).toBe(0)
  expect(scene.its(M.Lost)).toBe(0)
  expect(scene.counts).toEqual([0, 0])
})

inRust("private waits go on beside a lost member", () => {
  const scene = new Scene({ members: 1 })
  const waiter = scene.join(FIRST)
  scene.join(SECOND)
  scene.condemn()
  const [first, caller] = scene.by(LIVING)
  const [other, agent] = scene.by(waiter)
  expect(other.enter_wait(agent, WORD)).toBe(0)
  expect(first.wake_at(caller, WORD, 1)).toBe(1)
  expect(other.leave_wait(agent)).toBeGreaterThanOrEqual(0)
  scene.bury()
  expect(other.enter_wait(agent, WORD)).toBe(0)
  expect(first.wake_at(caller, WORD, 1)).toBe(1)
  expect(scene.its(M.Torn)).toBe(0)
})

/** A mapped group with both threads in. The lost member has a runner, and the first one has the part. */
function mappedWithRunner(): { scene: Scene; part: number; runner: number } {
  const scene = new Scene()
  const part = scene.partOf(scene.map())
  const runner = scene.runner(LOST)
  scene.enter(LIVING)
  scene.enter(LOST)
  const [calls, caller] = scene.by(LIVING)
  expect(calls.mapping_busy(caller, part, Busy.Take)).toBe(0)
  return { scene, part, runner }
}
/** The runner of the lost member stops. That gives back its turn, and nothing of anybody else. */
function expectCleanStop(scene: Scene, part: number, runner: number): void {
  expect(scene.counts).toEqual([2, 0])
  const wake = scene.of(LIVING, P.Wake)
  scene.runnerGone(runner)
  expect(scene.counts).toEqual([1, 0])
  expect(scene.of(LIVING, P.Wake)).not.toBe(wake)
  expect(scene.its(M.Torn)).toBe(0)
  expect(scene.busyOf(part)).toBe(FIRST + 1)
}

inRust("a runner that stops after its member has ended leaves a mapped group whole", () => {
  const { scene, part, runner } = mappedWithRunner()
  scene.end(LOST)
  expectCleanStop(scene, part, runner)
})

inRust("a Worker that is lost after its member has ended leaves the turn to the runner", () => {
  const { scene, part, runner } = mappedWithRunner()
  scene.end(LOST)
  scene.condemn()
  scene.bury()
  expect(scene.its(M.Torn)).toBe(0)
  expectCleanStop(scene, part, runner)
})

inRust("a member stays in its turn when its runner stops first, until it ends", () => {
  const { scene, part, runner } = mappedWithRunner()
  scene.runnerGone(runner)
  expect(scene.of(LOST, P.Kill)).toBe(Signal.KILL)
  expect(scene.counts).toEqual([2, 0])
  scene.end(LOST)
  expect(scene.counts).toEqual([1, 0])
  expect(scene.its(M.Torn)).toBe(0)
  expect(scene.busyOf(part)).toBe(FIRST + 1)
})
