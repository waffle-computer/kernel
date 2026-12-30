/**
 * One change can free a row of a table and take the same row again. A Worker is ended at each step of such a change, and
 * another one takes the lock over. Then the tables are as before the change or as after it.
 */
import { afterAll, expect, test } from "bun:test"
import { Ctl, EpollBit } from "../../../kernel/tables/events.ts"
import { F } from "../../../kernel/tables/layout.ts"
import type { Kernel } from "../core.ts"
import { LockKind, LockMode, NO_END } from "../../../kernel/tables/file-locks.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { copyOf, differences, copyInto, restore, tablesOf } from "../compared-tables.ts"
import { makeWorld, newWorker, OTHER, WORKER, type World } from "../world.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

type Change = (kernel: Kernel) => number
const INODE = 7
const byte = new Uint8Array(1)

class Ended extends Error {}

/** Runs `change` in a new Worker that is ended after `steps` steps. Answers whether it came that far. */
function endsAfter(steps: number, { kernel, at, tasks }: World, change: Change): boolean {
  const doomed = newWorker(kernel.memory, at, WORKER, tasks)
  const live = tablesOf(doomed)
  let left = steps
  let relic: ReturnType<typeof copyOf> | undefined
  doomed.kernel.chaos = () => {
    if (left-- > 0) return
    // One that throws tidies up after itself, and one that is ended does not.
    relic ??= copyOf(live)
    throw new Ended()
  }
  try {
    change(doomed.kernel)
  } catch (error) {
    if (!(error instanceof Ended)) throw error
  }
  if (!relic) return false
  copyInto(live, relic)
  return true
}
/** What is wrong after each step at which the Worker can end. */
function leftOvers(world: World, change: Change): { steps: number; wrong: string[] } {
  const live = tablesOf(world)
  const before = copyOf(live)
  expect(change(newWorker(world.kernel.memory, world.at, WORKER, world.tasks).kernel)).toBe(0)
  const after = copyOf(live)
  const { files } = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
  const wrong: string[] = []
  let steps = 0
  for (restore(live, before); endsAfter(steps, world, change); restore(live, before)) {
    if (files.lock.takeOver(WORKER + 1)) {
      files.mend()
      files.lock.drop()
    }
    const old = differences(live, before, true)
    const isDone = differences(live, after, true).length === 0
    if (old.length > 0 && !isDone) wrong.push(`after ${steps} steps: ${old.join("; ")}`)
    steps++
  }
  return { steps, wrong }
}
/** A program with both ends of a pipe. */
function scene() {
  const world = makeWorld()
  const { slot } = world.tasks[0]!
  const [from, to] = world.kernel.pipe(slot, false) as readonly [number, number]
  return { world, slot, from, to }
}

for (const kind of [LockKind.FLOCK, LockKind.PROCESS, LockKind.FILE])
  test(`a lock of kind ${LockKind[kind]} that turns from writing to reading`, () => {
    const { world, slot, to } = scene()
    const file = world.kernel.file(slot, to)
    const ask =
      (mode: LockMode): Change =>
      (kernel) =>
        addedTo(kernel).locks.change(
          slot,
          file,
          { kind, inode: INODE, mode, start: 1, end: NO_END },
          false,
        )
    expect(ask(LockMode.WRITE)(world.kernel)).toBe(0)
    const { steps, wrong } = leftOvers(world, ask(LockMode.READ))
    expect(wrong).toEqual([])
    expect(steps).toBeGreaterThan(0)
  })

test("a watch between two others that is set to other events", () => {
  const { world, slot, from, to } = scene()
  const { kernel } = world
  const epoll = addedTo(kernel).epolls.create(slot, true)
  const control =
    (how: Ctl, fd: number, events: number, data: number): Change =>
    (one) =>
      addedTo(one).epolls.control(slot, epoll, how, fd, events, data, data)
  const middle = kernel.dup(slot, from, 0, false, false)
  const last = kernel.dup(slot, from, 0, false, false)
  for (const fd of [from, middle, last]) expect(control(Ctl.ADD, fd, Ready.In, fd)(kernel)).toBe(0)
  // So that all three are also among those with something to tell.
  kernel.writePipe(slot, kernel.fileWord(kernel.file(slot, to), F.Target), false, byte)
  const { steps, wrong } = leftOvers(world, control(Ctl.MOD, middle, Ready.In | EpollBit.ET, 0))
  expect(wrong).toEqual([])
  expect(steps).toBeGreaterThan(0)
})
