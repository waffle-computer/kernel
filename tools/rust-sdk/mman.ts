import { expect } from "bun:test"
import { withCommand } from "./command.ts"

export async function testMman(bytes: Uint8Array<ArrayBuffer>) {
  const path = "/bin/mman"
  await withCommand(path, bytes, async (runtime) => {
    const result = await runtime.run(path, [], { cwd: "/work", deadlineMs: 60_000 })
    expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe("mman ok\n")
  })
}
