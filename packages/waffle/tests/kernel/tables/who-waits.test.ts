/** The report of a hang says on which lists the sleeping threads are. */
import { afterAll, expect, test } from "bun:test"
import { P, WOULD_BLOCK } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { whoWaits } from "../who-waits.ts"
import { makeWorld, newTask, USERS } from "../world.ts"

await chooseForFile(afterAll)

test("a reader of an empty pipe is on its list until somebody writes", () => {
  const world = makeWorld()
  const { kernel } = world
  const [reader, writer] = [newTask(world, USERS[0]!), newTask(world, USERS[0]!)]
  expect(whoWaits(kernel)).toEqual([])
  const pipe = kernel.newPipe()
  expect(kernel.readPipe(reader.slot, pipe, false, new Uint8Array(1))).toBe(WOULD_BLOCK)
  expect(whoWaits(kernel)).toEqual([
    `${reader.slot} on the list for bytes: pipe ${pipe}, readers 1, writers 1, head 0, tail 0`,
  ])
  const wake = kernel.proc(reader.slot, P.Wake)
  expect(kernel.writePipe(writer.slot, pipe, false, new Uint8Array(1))).toBe(1)
  expect(whoWaits(kernel)).toEqual([])
  expect(kernel.proc(reader.slot, P.Wake)).not.toBe(wake)
})
