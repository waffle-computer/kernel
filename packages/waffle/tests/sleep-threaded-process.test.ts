import { afterEach, expect, test } from "bun:test"
import { hasSleepHooks } from "../browser/worker/sleep/profile.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { threadedSleepReadSource } from "./fixtures/wafflify-threaded.js"

const HANG_MS = 30_000
let runtime: ReturnType<typeof createRuntime> | undefined
afterEach(async () => {
  await runtime?.dispose()
  runtime = undefined
})

for (const queued of [true, false])
  test(`a threaded program that links the sleep hooks reads ${queued ? "queued" : "later"} input without sleeping`, async () => {
    const prepare = await loadWafflify()
    const { bytes, receipt } = prepare(await threadedSleepReadSource(), InterruptProfile.Supervised)
    const path = "/bin/threaded-read"
    runtime = createRuntime({ filesystem: { storage: "memory" } })
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "threaded-read",
        programs: [{ path, source: async () => bytes, prepared: receipt }],
      }),
    ])
    const terminal = runtime.openTerminal()
    const input = new TextEncoder().encode("Q\n")
    if (queued) expect(terminal.write(input)).toBe(input.length)
    const command = runtime.spawn(path, [], { terminal })
    if (!queued) {
      const reader = terminal.output.getReader()
      expect((await reader.read()).value).toEqual(new TextEncoder().encode("?"))
      reader.releaseLock()
      expect(terminal.write(input)).toBe(input.length)
    }
    const { exit } = await bounded(command.result, HANG_MS, "threaded PTY read")
    expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: input[0] })
    expect(hasSleepHooks(new WebAssembly.Module(bytes))).toBe(false)
  })
