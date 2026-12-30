import { afterAll, expect, test } from "bun:test"
import { P } from "../../../kernel/tables/layout.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("only the chosen process hears the page and neither waits for the disk", () => {
  const { kernel, tasks, wakes } = makeWorld()
  const first = tasks[0]!.slot
  const second = tasks[1]!.slot
  const words = () => [kernel.proc(first, P.Wake), kernel.proc(second, P.Wake)] as const
  const [one, two] = words()
  wakes.wakeProcess(second)
  expect(words()).toEqual([one, two + 1])
  wakes.diskAnswered()
  expect(words()).toEqual([one, two + 1])
})
