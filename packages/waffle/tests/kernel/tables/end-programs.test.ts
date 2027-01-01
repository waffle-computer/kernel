import { afterAll, expect, test } from "bun:test"
import { P } from "../../../kernel/tables/layout.ts"
import { endPrograms } from "../end-programs.ts"
import { createHost, endProcess, forkChild, liveIn } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

/** The page has started a shell, and the shell a program. Whoever was there before is spared. */
function started() {
  const { kernel } = makeWorld()
  const spared = new Set(liveIn(kernel))
  const page = createHost(kernel)
  const shell = forkChild(kernel, page)
  const program = forkChild(kernel, shell)
  const pidOf = (slot: number): number => kernel.proc(slot, P.Pid)
  return { kernel, spared, page, shell, program, pidOf }
}

test("a program is ended when its shell was faster and is gone already", () => {
  const { kernel, spared, page, shell, program, pidOf } = started()
  const [first, second] = [pidOf(shell), pidOf(program)]
  const told: number[] = []
  endPrograms(kernel, spared, (pid) => {
    told.push(pid)
    endProcess(kernel, pid === first ? shell : program, 0)
  })
  expect(told).toEqual([first, second])
  expect(liveIn(kernel).filter((slot) => !spared.has(slot))).toEqual([page])
})

test("a program is ended that begins while others are told to end", () => {
  const { kernel, spared, program, pidOf } = started()
  const told: number[] = []
  let late = 0
  endPrograms(kernel, spared, (pid) => {
    told.push(pid)
    late ||= pidOf(forkChild(kernel, program))
  })
  expect(told).toContain(late)
})

test("all get the signal but the page and those that are spared", () => {
  const { kernel, spared, page, shell, program } = started()
  endPrograms(kernel, new Set(spared).add(program))
  const isTold = (slot: number): boolean => kernel.proc(slot, P.Kill) !== 0
  expect([page, shell, program].map(isTold)).toEqual([false, true, false])
})
