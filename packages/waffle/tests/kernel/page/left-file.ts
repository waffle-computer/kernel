/** A file that is deleted and closed, and that nobody has freed yet. */
import { expect } from "bun:test"
import { Head } from "../../../kernel/tables/store.ts"
import type { Beside } from "./beside.ts"

/** Stop between the last close and its normal cleanup, as a lost Worker can. */
export function leaveFileForPage({ system, world }: Beside, size = 1): void {
  const { core } = world.kernel
  if (!core || typeof core.kernel.close !== "function") throw new Error("missing Rust close")
  const path = "/to-free"
  const bytes = new Uint8Array(size).fill(42)
  expect(system.write(path, bytes)).toBe(bytes.length)
  const fd = system.open(path)
  expect(fd).toBeGreaterThanOrEqual(0)
  expect(system.unlink(path)).toBe(0)
  expect(core.kernel.close(core.caller(system.task.slot), fd)).toBeGreaterThanOrEqual(0)
  expect(world.store[Head.DYING]).toBeGreaterThan(0)
}
