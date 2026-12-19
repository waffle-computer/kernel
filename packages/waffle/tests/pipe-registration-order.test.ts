import { expect, test } from "bun:test"
import { PipeRealm } from "./fixtures/pipe-interleave.ts"

test("reader-first creation hands off a partially consumed record exactly once", () => {
  const page = new PipeRealm()
  const guest = new PipeRealm()
  const registry = new page.pipes.PipePublicationRegistry({ processCapacity: 8 })
  for (const pid of [1, 2]) registry.registerProcess(pid)
  const pipe = new page.pipes.PipeController({ registry })
  const first = pipe.retain(1, "read")
  const writer = pipe.retain(1, "write")
  const buffer = new Uint8Array(4)
  try {
    expect(writer.tryWrite([Uint8Array.of(65, 66, 67, 68)])).toBe(4)
    expect(first.tryRead([buffer.subarray(0, 1)])).toBe(1)
    const second = guest.adopt(first).forProcess(2)
    first.close()
    writer.close()
    expect(second.tryRead([buffer.subarray(1)])).toBe(3)
    expect(Array.from(buffer)).toEqual([65, 66, 67, 68])
    expect(second.tryRead([buffer])).toBe(0)
    second.close()
    expect(pipe.closed).toBe(true)
    expect(registry.cellsInUse).toBe(0)
  } finally {
    pipe.dispose()
  }
})
