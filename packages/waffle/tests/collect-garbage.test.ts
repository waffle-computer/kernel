import { expect, test } from "bun:test"
import { resolve } from "node:path"

const PACKAGE = resolve(import.meta.dir, "..")
/** Programs that waited are the hardest to collect: the engine leaves something of them on the stack. */
const WAITED = "./tests/kernel/abi/entrance.test.ts"
const [CHILD_MS, HANG_MS] = [60_000, 70_000] as const

test(
  "a program that waited is collected without a collection of Bun's own",
  async () => {
    await using child = Bun.spawn([process.execPath, "test", WAITED], {
      cwd: PACKAGE,
      env: { ...process.env, BUN_GC_TIMER_DISABLE: "1" },
      stdout: "ignore",
      stderr: "pipe",
      timeout: CHILD_MS,
      killSignal: "SIGKILL",
    })
    const said = await new Response(child.stderr).text()
    expect(await child.exited, said).toBe(0)
  },
  HANG_MS,
)
