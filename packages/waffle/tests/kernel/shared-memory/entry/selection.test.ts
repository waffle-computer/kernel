/** Switch to a second image while the first is outside the guest, where no Wasm return gate can help. */
import { afterAll, expect, test } from "bun:test"
import { EIO } from "../../../../core/control/errno.ts"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { finished, finishedAsleep } from "../../../../kernel/shared-memory/entry/waiting.ts"
import { stepsImport } from "../../../../kernel/shared-memory/work/waiting.ts"
import { Threads } from "../../../../kernel/worker/instances/threads.ts"
import { registerName } from "../../../../kernel/worker/prepare/registers.ts"
import type { Image } from "../../../../kernel/worker/program.ts"
import { makeTask } from "../../../../kernel/worker/task/task.ts"
import { chooseForFile } from "../../scene.ts"
import { MAPPED, PAGE, Rig } from "./fixture.ts"

await chooseForFile(afterAll)
const OTHER_TURN = 91

function setup() {
  const rig = new Rig({ isMapped: false })
  const { place, task, program } = rig
  const exports = { [registerName(0)]: program.note_turn }
  const threads = new Threads({ place, exports } as unknown as Image, 1)
  const a = threads.take(true).place
  const b = threads.take().place
  a.seat.proc = task
  b.seat.proc = makeTask(task.slot + 1, task.pid, task.home)
  const other = () => void b.seat.enter!()
  a.seat.enter!()
  const entry = a.entry!
  const thread = entry.begin(task)
  other()
  program.note_turn.value = OTHER_TURN
  const unchanged = () => {
    other()
    expect(program.note_turn.value).toBe(OTHER_TURN)
  }
  return { rig, entry, thread, other, unchanged, select: a.seat.enter! }
}

test("start, late binding, refill and the final exchange use the image that owns the turn", async () => {
  const { rig, entry, thread, other, unchanged, select } = setup()
  await thread.start()
  unchanged()
  rig.map()
  select()
  const loaded = Promise.withResolvers<void>()
  rig.loading = loaded.promise
  const ready = entry.readyToFill()
  other()
  loaded.resolve()
  await ready
  unchanged()
  thread.fill(0, { copy: MAPPED, twin: MAPPED + PAGE, bytes: PAGE }, new SharedArrayBuffer(PAGE))
  expect(rig.place.entry!.current).toBe(entry)
  other()
  await thread.before()
  unchanged()
  thread.leave()
})

test("a sibling between publication and sleep cannot take the call or its next turn", async () => {
  const { rig, entry, thread, other, unchanged, select } = setup()
  await thread.start()
  rig.map()
  await entry.readyToFill()
  select()
  const calls: number[] = []
  const sleep = async () => {
    calls.push(rig.place.seat.proc.slot)
    other()
  }
  const done = entry.outside(rig.task, sleep, { sleep, isOver: () => false })
  queueMicrotask(other)
  await done
  expect(calls).toEqual([rig.task.slot])
  unchanged()
  thread.leave()
})

test("a sibling between reentry and the next write leaves the caller selected for its notes", async () => {
  const { rig, entry, thread, other } = setup()
  await thread.start()
  const sleep = async () => {
    queueMicrotask(() => queueMicrotask(other))
  }
  await entry.outside(rig.task, sleep, { sleep, isOver: () => false })
  expect(rig.place.entry!.current).toBe(entry)
  thread.leave()
})

test("each step resumes on its own image, inside and outside a call", async () => {
  const { rig, entry, other, select } = setup()
  const { kernel } = rig.world
  function* steps() {
    yield { settles: Promise.resolve().then(other) }
    expect(rig.place.entry!.current).toBe(entry)
  }
  await finished({ kernel }, steps(), select)
  const sleep = async () => other()
  await finishedAsleep({ kernel }, rig.task, steps(), { sleep, isOver: () => false }, select)
})

test("two mapping calls keep the right operation and the right answer from the page", async () => {
  const { rig, other, select } = setup()
  const { seat, entry } = rig.place
  const wanted = 1
  const buffers = {
    get: () => undefined,
    request: async (part: number) => (part === wanted ? EIO : 0),
  }
  function* ask(part: number) {
    yield { part }
    return part
  }
  const spec = stepsImport(
    seat,
    rig.placement,
    { kernel: rig.world.kernel, buffers },
    () => entry!.current,
    ask,
  )
  const look = (part: number) => spec.call(part, 0, 0, 0, 0)
  select()
  expect(look(wanted)).toBe(BLOCK)
  other()
  expect(look(wanted + 1)).toBe(BLOCK)
  await Promise.resolve()
  select()
  expect(look(wanted)).toBe(EIO)
  other()
  expect(look(wanted + 1)).toBe(wanted + 1)
})

test("siblings use one Wasm wrapper for the signal dispatcher", () => {
  const { rig, entry } = setup()
  const dispatch = () => 1
  expect(entry.aroundHandlers(dispatch)).toBe(rig.place.entry!.current.aroundHandlers(dispatch))
})
