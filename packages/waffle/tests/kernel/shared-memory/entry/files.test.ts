import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { BLOCK, SignalInfo } from "../../../../kernel/abi/calls.ts"
import { waitsOf } from "../../../../kernel/core/waits.ts"
import type { FileParts, MappedImports } from "../../../../kernel/shared-memory/entry/contract.ts"
import { P, Signal } from "../../core.ts"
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
    putAside: () => {
      said.push("aside")
      return () => void said.push("back")
    },
  }
  return { said, files }
}

/** A wait that sleeps `sleeps` times, in a program whose handler also does what `then` says. */
function handled(sleeps: number, then: () => void = () => {}) {
  const rig = new Rig({ canMap: false })
  const { said, files } = parts(rig, sleeps, 29)
  rig.place.seat.dispatch = async () => {
    rig.world.calls.claim(rig.task, new SignalInfo())
    said.push("handler")
    then()
    return 1
  }
  return { rig, said, file_wait: importsOf(rig, { files, work: undefined }).file_wait }
}

inRust(
  "without mapped files an ordinary disk need goes on, and any other call says what is missing",
  () => {
    const { file_need, ...others } = importsOf(new Rig({ canMap: false }))
    expect(file_need(0)).toBe(0)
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

inRust(
  "a wait for a file keeps its place while a handler runs, and its errno ends the call",
  async () => {
    const { said, rig, file_wait } = handled(1)
    rig.send(Signal.INT)
    expect(await rig.run("ii", file_wait, [0, PART])).toBe(29)
    expect(said).toEqual([`wait ${PART}`, "aside", "handler", "back", `wait ${PART}`])
    expect(rig.take()).toEqual([])
  },
)

inRust(
  "a wait that was woken looks again before the handler of a signal that came meanwhile",
  async () => {
    const { said, rig, file_wait } = handled(1)
    rig.onSleep = () => {
      rig.onSleep = undefined
      rig.send(Signal.INT)
    }
    expect(await rig.run("ii", file_wait, [0, PART])).toBe(29)
    expect(said).toEqual([`wait ${PART}`, `wait ${PART}`])
  },
)

inRust("a handler that jumps out of a wait for a file leaves nothing of it behind", async () => {
  const jump = new Error("siglongjmp")
  const { said, rig, file_wait } = handled(1, () => {
    throw jump
  })
  rig.send(Signal.INT)
  await expect(rig.run("ii", file_wait, [0, PART])).rejects.toBe(jump)
  expect(said).toEqual([`wait ${PART}`, "aside", "handler", "back", "forget"])
})
