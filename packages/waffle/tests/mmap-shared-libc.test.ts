import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { ProcessExitKind } from "../proc/types.js"
import { runLibcGuestFixture } from "./libc-guest-runner.js"

const fixtures = process.env.WAFFLE_LIBC_FIXTURES
const expected = readFileSync(
  new URL("./fixtures/libc-mmap-shared.expected", import.meta.url),
  "utf8",
)

describe.skipIf(!fixtures)("non-threaded shared-memory MAP_SHARED libc fixture", () => {
  test("exercises live MAP_SHARED memfd copy-on-grow, seals, and shm_open in Waffle", async () => {
    const result = await runLibcGuestFixture(
      fixtures!,
      "libc-mmap-shared.wasm",
      "/bin/libc-mmap-shared",
    )
    expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe(expected)
    expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
  }, 60_000)
})
