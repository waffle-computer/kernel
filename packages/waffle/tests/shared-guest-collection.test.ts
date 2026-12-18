import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { ProcessExitKind } from "../proc/types.js"
import { collectGarbage } from "./collect-garbage.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { generatedRuntimeThreadModule } from "./threads-runtime-modules.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const EXECUTABLE = "/bin/threads"
const PROGRAMS = 4

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step()
})

test("the page keeps no finished process's shared memory alive", async () => {
  const errors: string[] = []
  const runtime = createThreadRuntime(true, errors)
  cleanup.push(() => runtime.dispose())
  const source = generatedRuntimeThreadModule("join")
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "threads",
      programs: [{ path: EXECUTABLE, source: async () => source }],
    }),
  ])
  for (let run = 0; run < PROGRAMS; run++) {
    const { exit } = await runtime.spawn(EXECUTABLE, [], { stdin: "closed" }).result
    expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
  }
  // The runtime and its process records are still alive. Only a collected memory leaves the list.
  const held = () => runtime.sharedMemory.snapshot().sharedGuests
  await collectGarbage(() => held().length === 0)
  expect(held()).toEqual([])
  expect(errors).toEqual([])
})
