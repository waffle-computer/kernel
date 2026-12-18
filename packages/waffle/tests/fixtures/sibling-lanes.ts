import { createSiblingVfsIdentity } from "../../vfs/runtime-bridge.js"
import { connectTestVfsIdentity, createTestVfsIdentity } from "../vfs-test-fs.js"
import { createKernelLane, type KernelLane } from "./kernel-lane.js"

/** Run `test` with two lanes of one process, as two of its threads have, each running `module`. */
export function withSiblingKernelLanes(
  module: WebAssembly.Module,
  test: (a: KernelLane, b: KernelLane) => void,
): void {
  const identity = createTestVfsIdentity()
  const a = createKernelLane(connectTestVfsIdentity(identity), module)
  try {
    const sibling = connectTestVfsIdentity(createSiblingVfsIdentity(identity))
    const b = createKernelLane(sibling, module, { sibling: true })
    try {
      test(a, b)
    } finally {
      b.dispose()
    }
  } finally {
    a.dispose()
  }
}
