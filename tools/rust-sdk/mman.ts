import { expect } from "bun:test"
import { withCommand } from "./command.ts"

export const SHARED_FILES = "shared-files"

export async function testMman(bytes: Uint8Array<ArrayBuffer>, mode?: typeof SHARED_FILES) {
  const path = "/bin/mman"
  const args = mode ? [mode] : []
  const result = await withCommand(path, bytes, (runtime) =>
    runtime.run(path, args, { cwd: "/work", deadlineMs: 60_000 }),
  )
  expect(result).toBeDefined()
  expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(new TextDecoder().decode(result.stdout.bytes)).toBe(`mman ${mode ?? "ENOSYS"} ok\n`)
}
