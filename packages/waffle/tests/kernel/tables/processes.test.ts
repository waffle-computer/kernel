import { afterAll, expect, test } from "bun:test"
import { Errno } from "../../../kernel/tables/layout.ts"
import { createHost, programTask, tryCreateHost } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("a full process table refuses a request and stops required setup", () => {
  const { kernel, tasks, at } = makeWorld()
  for (let slot = tasks.length; slot < at.processes; slot++) expect(createHost(kernel)).toBe(slot)
  expect(tryCreateHost(kernel)).toBe(-Errno.AGAIN)
  const refused = `no process: ${-Errno.AGAIN}`
  expect(() => createHost(kernel)).toThrow(refused)
  expect(() => programTask(kernel)).toThrow(refused)
})
