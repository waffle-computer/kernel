import { expect, test } from "bun:test"
import { ENOSPC } from "../core/control/errno.js"
import { DEFAULT_BOUNDED_PTY_CAPACITY, DEFAULT_ROOT_PTY_CAPACITY } from "../core/tty-table-boot.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { createRuntime, type BootedSystem } from "../runtime.js"
import { consoleWriterWat, Ending } from "./fixtures/console-writer.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { testSharedMemory } from "./fixtures/shared-memory-platform.js"

const bounded = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

async function fill(system: BootedSystem, capacity: number) {
  await system.console.ready
  for (let slot = 1; slot < capacity; slot++) {
    const tty = await system.openTerminal().ready
    expect(tty.slavePath).toBe(`/dev/pts/${slot}`)
  }
  const overflow = system.openTerminal()
  const failure = await overflow.ready.catch((error: unknown) => error)
  expect(failure).toMatchObject({ errno: ENOSPC })
}

for (const [platform, capacity] of [
  [bounded, DEFAULT_BOUNDED_PTY_CAPACITY],
  [testSharedMemory, DEFAULT_ROOT_PTY_CAPACITY],
] as const) {
  test(`booted PID 1 admits ${capacity} PTYs including the console`, async () => {
    const init = await compileWat("idle-init", consoleWriterWat(1, Ending.STAY))
    await withIsolatedLedger(platform, async () => {
      const runtime = createRuntime({ sharedMemory: platform, filesystem: { storage: "memory" } })
      try {
        await runtime.filesystem.writeFile("/init", init, { mode: 0o755 })
        const system = await runtime.boot("/init")
        await fill(system, capacity)
        await system.forceStop()
      } finally {
        await runtime.dispose()
      }
    })
  }, 60_000)
}
