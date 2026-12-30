/** A memory group has whole processes with one thread each, and never a memory that somebody waits to get back. */
import { expect } from "bun:test"
import { Errno, M, P, Signal, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { inRust, LIVING, LOST, Scene } from "./mapping-group.ts"
import { HOST } from "./memory-groups/table.ts"
import { FIRST, NOW } from "./memory-groups/workers.ts"

/** The call is refused with `errno`, and all rows are as they were. */
function expectRefusal(scene: Scene, errno: number, call: () => number): void {
  const before = scene.workers.save()
  const answer = call()
  expect(answer).toBe(-errno)
  expect(scene.workers.isAs(before)).toBe(true)
}
const openGroup = (scene: Scene, slot: number, worker?: number): number => {
  const [calls, caller] = scene.by(slot, worker)
  return calls.open_group(caller)
}
/** A child that runs in the memory of the first process, which waits for it. */
function lend(scene: Scene): number {
  const [calls, caller] = scene.by(LIVING)
  const child = calls.fork(caller, NOW)
  expect(child).toBeGreaterThan(LIVING)
  expect(calls.pass_memory(caller, child)).toBe(0)
  expect(scene.of(child, P.Memory)).toBe(scene.memory + 1)
  return child
}

inRust("a borrowed memory can't become a group", () => {
  const scene = new Scene({ isGroup: false })
  const child = lend(scene)
  expectRefusal(scene, Errno.INVAL, () => openGroup(scene, child))
})

inRust("a memory that has come back can become a group", () => {
  const scene = new Scene({ isGroup: false })
  const child = lend(scene)
  const [calls, caller] = scene.by(child)
  expect(calls.pass_memory(caller, LIVING)).toBe(0)
  scene.end(child)
  expect(scene.of(LIVING, P.Memory)).toBe(scene.memory + 1)
  expect(openGroup(scene, LIVING)).toBe(0)
  expect(scene.join(FIRST)).toBe(child)
})

inRust("a loan of a mapped memory comes back whole", () => {
  const scene = new Scene({ isGroup: false })
  const map = scene.map()
  const child = lend(scene)
  const [calls, caller] = scene.by(child)
  expect(calls.mapping_next(caller, 0)).toBe(map)
  expect(calls.pass_memory(caller, LIVING)).toBe(0)
  scene.end(child)
  const [own, agent] = scene.by(LIVING)
  expect(own.mapping_next(agent, 0)).toBe(map)
  expect(scene.its(M.Torn)).toBe(0)
})

inRust("a member can't lend the memory of its group", () => {
  const scene = new Scene()
  const [calls, caller] = scene.by(LIVING)
  expectRefusal(scene, Errno.NOSYS, () => calls.fork(caller, NOW))
})

inRust("a child with a memory of its own can open a group", () => {
  const scene = new Scene({ isGroup: false })
  const [calls, caller] = scene.by(LIVING)
  const forked = calls.fork(caller, NOW)
  const spawned = calls.spawn_child(caller, NOW, 0, 0, 0, 0)
  for (const child of [forked, spawned]) {
    expect(child).toBeGreaterThan(LIVING)
    scene.give(child)
    expect(openGroup(scene, child)).toBe(0)
  }
})

/** The first process is in its turn, and has been told to end. */
function tellToEnd(scene: Scene): void {
  const [calls, caller] = scene.by(HOST)
  expect(calls.kill(caller, scene.of(LIVING, P.Pid), Signal.KILL)).toBe(0)
  expect(scene.of(LIVING, P.Kill)).toBe(Signal.KILL)
}
function expectNothingLeft(scene: Scene): void {
  scene.condemn(FIRST)
  scene.bury(FIRST)
  expect(scene.counts).toEqual([0, 0])
  expect(scene.its(M.Maps)).toBe(0)
}

inRust("a program that has been told to end can't open a group", () => {
  const scene = new Scene({ isGroup: false })
  scene.enter(LIVING)
  tellToEnd(scene)
  expectRefusal(scene, Errno.AGAIN, () => openGroup(scene, LIVING))
  expectNothingLeft(scene)
})

inRust("a program that is told to end just after it has opened a group leaves nothing", () => {
  const scene = new Scene({ isGroup: false })
  scene.enter(LIVING)
  expect(openGroup(scene, LIVING)).toBe(0)
  tellToEnd(scene)
  expectNothingLeft(scene)
})

inRust("a program with threads can't open a group, whichever thread asks", () => {
  const scene = new Scene({ isGroup: false })
  expect(scene.thread(LIVING)).toBeGreaterThan(1)
  const thread = scene.of(LIVING, P.NextThread) - 1
  expectRefusal(scene, Errno.INVAL, () => openGroup(scene, LIVING))
  expectRefusal(scene, Errno.INVAL, () => openGroup(scene, thread, FIRST))
})

inRust("no member of a group can start a thread", () => {
  const scene = new Scene()
  const [first, other] = [scene.by(LIVING), scene.by(LOST)]
  for (const [calls, caller] of [first, other])
    expectRefusal(scene, Errno.NOSYS, () => calls.spawn_thread(caller, 0, 0, 0, 0, NOW))
})

inRust("a program outside a group has threads, also after it has left one", () => {
  const scene = new Scene({ isGroup: false })
  expect(scene.thread(LIVING)).toBe(2)
  const thread = scene.of(LIVING, P.NextThread) - 1
  const [calls, caller] = scene.by(thread, FIRST)
  expect(calls.end(caller, THREAD_OVER, NOW)).toBe(0)
  expect(scene.of(LIVING, P.Threads)).toBe(0)

  const member = new Scene()
  const [own, agent] = member.by(LIVING)
  expect(own.release_memory(agent)).toBe(0)
  member.give(LIVING)
  expect(member.thread(LIVING)).toBe(2)
})
