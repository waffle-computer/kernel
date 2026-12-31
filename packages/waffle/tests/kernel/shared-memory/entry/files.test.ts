import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { EINTR } from "../../../../kernel/abi/wire.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import type { RustCore } from "../../../../kernel/core/core.ts"
import { waitsOf } from "../../../../kernel/core/waits.ts"
import type { FileParts, MappedImports } from "../../../../kernel/shared-memory/entry/contract.ts"
import { Need } from "../../../../kernel/shared-memory/needs.ts"
import { P, Signal } from "../../../../kernel/tables/layout.ts"
import { makeTask } from "../../../../kernel/worker/task/task.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { Rig } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PART = 5
type Call = (...args: number[]) => number

/** What a program that maps nothing itself has for its file calls. */
function importsOf(rig: Rig, mapped?: MappedImports) {
  const { place, placement, world } = rig
  const waits = waitsOf(place.seat, world.calls, placement, () => 0, mapped)
  const { file_need, file_take, file_finish, file_wait, mapping_work, mapping_futex } = waits
  const direct = { file_need, file_take, file_finish, mapping_work, mapping_futex }
  return { ...(direct as unknown as Record<keyof typeof direct, Call>), file_wait }
}
/** Parts for which a call has to wait `sleeps` times. */
function parts(rig: Rig, sleeps: number, answer = 0) {
  const said: string[] = []
  const { kernel } = rig.world
  let left = sleeps
  const files: FileParts = {
    need: () => PART,
    take: (_caller, part) => part,
    finish: (_caller, part, result, write) => void said.push(`finish ${part} ${result} ${write}`),
    wait: (_caller, part) => {
      said.push(`wait ${part}`)
      if (left-- <= 0) return answer
      kernel.parkedAt = kernel.proc(rig.task.slot, P.Wake)
      return BLOCK
    },
    forget: () => void said.push("forget"),
  }
  return { said, files }
}

/** A wait that sleeps `sleeps` times, in a program that has a handler. */
function handled(sleeps: number) {
  const rig = new Rig({ canMap: false })
  const { said, files } = parts(rig, sleeps, 29)
  rig.place.seat.dispatch = async () => {
    rig.world.signals.claimSignal(rig.task.slot)
    said.push("handler")
    return 1
  }
  return { rig, said, file_wait: importsOf(rig, { files, work: undefined }).file_wait }
}

inRust(
  "without mapped files an ordinary disk need goes on, and any other call says what is missing",
  () => {
    const rig = new Rig({ canMap: false })
    const { file_need, ...others } = importsOf(rig)
    const { stage } = rig.world.kernel.core as RustCore
    const area = new DataView(stage.buffer, stage.byteOffset - AREA.STAGE, AREA.BYTES)
    area.setInt32(AREA.NEED_FIRST, 0, true)
    expect(file_need(0)).toBe(0)
    area.setInt32(AREA.NEED_COUNT, PART, true)
    for (const need of [Need.Mapping, Need.Resize]) {
      area.setInt32(AREA.NEED_FIRST, need, true)
      expect(() => file_need(0)).toThrow("needs a mapped file")
    }
    for (const name of ["file_take", "file_finish", "mapping_work", "mapping_futex"] as const)
      expect(() => others[name](0, PART)).toThrow("no part in mapped files")
  },
)

inRust("a program that maps nothing has the calls for files that others have mapped", async () => {
  const rig = new Rig({ canMap: false })
  const { said, files } = parts(rig, 2)
  const { file_need, file_take, file_finish, file_wait } = importsOf(rig, {
    files,
    work: undefined,
  })
  expect([file_need(0), file_take(0, PART)]).toEqual([PART, PART])
  file_finish(0, PART, 3, 1)
  expect(said.splice(0)).toEqual([`finish ${PART} 3 1`])
  rig.task.deadline = 0
  rig.task.forChild = true
  expect(await rig.run("ii", file_wait, [0, PART])).toBe(0)
  expect([rig.task.deadline, rig.task.forChild]).toEqual([Infinity, false])
  expect(said.filter((what) => what.startsWith("wait"))).toHaveLength(3)
  expect(rig.take()).toEqual(["sleep", "sleep"])
})

for (const [when, isDue] of [
  ["is due before it sleeps", true],
  ["comes while it sleeps", false],
] as const)
  inRust(`a wait for a file runs no handler of a signal that ${when}`, async () => {
    const { said, rig, file_wait } = handled(2)
    const { kernel } = rig.world
    rig.isPatient = true
    let sleeps = 0
    rig.onSleep = () => {
      sleeps++
      if (!isDue && sleeps === 1) return rig.send(Signal.INT)
      // A signal that is due already is no wake, and the wait may not miss this one.
      setTimeout(() => kernel.wakeProcess(rig.task.slot), 1)
    }
    if (isDue) rig.send(Signal.INT)
    expect(await rig.run("ii", file_wait, [0, PART])).toBe(29)
    expect(sleeps).toBe(2)
    expect(said).toEqual(["forget", `wait ${PART}`, `wait ${PART}`, `wait ${PART}`])
    expect(await rig.call("sched_yield")).toBe(0)
    expect(said.at(-1)).toBe("handler")
  })

inRust("a kill ends a wait for a file, and the next one in its place begins anew", async () => {
  const { said, rig, file_wait } = handled(2)
  const { place, task, world } = rig
  rig.isPatient = true
  rig.onSleep = () => world.signals.kill(task.pid, Signal.KILL)
  await expect(rig.run("ii", file_wait, [0, PART])).rejects.toBe(LEAVE)
  expect(said.splice(0)).toEqual(["forget", `wait ${PART}`])
  expect(world.kernel.proc(task.slot, P.Kill)).toBe(Signal.KILL)
  // As one that has got the slot of the first.
  place.seat.proc = makeTask(task.slot, task.pid)
  await expect(rig.run("ii", file_wait, [0, PART])).rejects.toBe(LEAVE)
  expect(said).toEqual(["forget", `wait ${PART}`])
})

inRust(
  "a program without handlers can be asked to end while the page brings a file, and its next wait begins anew",
  async () => {
    const rig = new Rig({ canMap: false })
    const { said, files } = parts(rig, 1)
    const { file_wait } = importsOf(rig, { files, work: undefined })
    const { calls } = rig.world
    calls.takeAskedPage = () => true
    rig.send(Signal.INT)
    expect(await rig.run("ii", file_wait, [0, PART])).toBe(EINTR)
    calls.takeAskedPage = () => false
    expect(await rig.run("ii", file_wait, [0, PART])).toBe(0)
    expect(said).toEqual(["forget", `wait ${PART}`, "forget", `wait ${PART}`])
  },
)
