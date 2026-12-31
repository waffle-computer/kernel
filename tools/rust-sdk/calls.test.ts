import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { ProcessExitKind } from "../../packages/waffle/proc/types.ts"
import { WASI_TARGETS } from "../wasi-libc-install.ts"
import { WasmImportModule } from "../wasm-format.ts"
import { COMMAND_CAP_MS, MINUTE_MS, TEST_CAP_MS, testDeadline } from "./caps.ts"
import { withCommand } from "./command.ts"
import { profiles, stdFixture } from "./std.ts"

const bin = "calls"
const decoder = new TextDecoder()
const output = `putenv: two
putenv: three
gmtime_r: 2024-07-03 09:46:40 weekday=3 day=184 summer=0 offset=0
timegm: 2678400
timegm: 2024-08-03 09:46:40 weekday=6 day=215 summer=0 offset=0
localtime_r: 2023-12-31 19:00:00 weekday=0 day=364 summer=0 offset=-18000
zone: EST
localtime_r: 2024-07-03 05:46:40 weekday=3 day=184 summer=1 offset=-14400
zone: EDT
identity: unchanged
priority: unchanged
strsignal: Interrupt
strsignal: Terminated
strsignal: Segmentation fault
setitimer: SIGALRM
calls ok
`

let directory: string
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "waffle-calls-"))
})
afterAll(() => rm(directory, { recursive: true, force: true }), TEST_CAP_MS)

test.skipIf(process.platform !== "linux")(
  "libc calls for the environment, time, identity, priority and timers print this on Linux",
  async () => {
    const result = await startOwned(["cargo", "run", "--locked", "--quiet", "--bin", bin], {
      cwd: join(import.meta.dir, "process"),
      env: { ...process.env, CARGO_TARGET_DIR: join(directory, "native") },
      signal: testDeadline(),
      timeoutMs: COMMAND_CAP_MS,
      output: "pipe",
    }).result
    expect(result).toMatchObject({ exitCode: 0, stopped: false, stderr: "", stdout: output })
  },
  TEST_CAP_MS,
)

for (const target of WASI_TARGETS) {
  for (const profile of profiles) {
    test(
      `the same libc calls print the same lines on ${target} (${profile})`,
      async () => {
        const build = await stdFixture(directory, target, testDeadline())
        // Without this import, sync would return and flush nothing.
        const requiredImports = [`${WasmImportModule.RuntimeFs}.sync`]
        const bytes = await build({ project: "process", bin, profile, requiredImports })
        const path = "/bin/calls"
        const result = await withCommand(path, bytes, (runtime) =>
          runtime.run(path, [], { cwd: "/work", deadlineMs: MINUTE_MS }),
        )
        expect(decoder.decode(result.stderr.bytes)).toBe("")
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
        expect(decoder.decode(result.stdout.bytes)).toBe(output)
      },
      TEST_CAP_MS,
    )
  }
}
