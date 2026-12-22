import { expect, test } from "bun:test"
import { SUCCESS } from "../core/control/errno.js"
import { NodeKinds } from "../core/node-kinds.js"
import { RIGHTS_ALL } from "../core/rights.js"
import { WASI_AT_FDCWD } from "../core/wasi/constants.js"
import { O_CREAT, O_DIRECTORY } from "../core/wasi/preview1-flags.js"
import { createSiblingVfsIdentity } from "../vfs/runtime-bridge.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import { guestModule } from "./fixtures/publication-wasm.js"
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js"

const PATH = 1024
const FD_OUT = 160

const preview1 = guestModule("wasi_snapshot_preview1", [
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
])
const profile = guestModule("runtime_fs", [{ name: "chdir", parameters: ["i32", "i32"] }])

function open(lane: KernelLane, name: string, oflags = 0): number {
  const path = new TextEncoder().encode(name)
  new Uint8Array(lane.memory.buffer, PATH, path.length).set(path)
  const flags = [oflags, RIGHTS_ALL, RIGHTS_ALL, 0, FD_OUT]
  expect(lane.call("path_open", WASI_AT_FDCWD, 0, PATH, path.length, ...flags)).toBe(SUCCESS)
  return new DataView(lane.memory.buffer).getUint32(FD_OUT, true)
}

/**
 * Runs `body` on a lane that inherited its root descriptor, as a program started by a shell does,
 * with the opcodes of the requests it sends.
 */
function withInheritedRoot(body: (lane: KernelLane, requests: number[]) => void): void {
  const identity = createTestVfsIdentity()
  const requests: number[] = []
  const first = createKernelLane(connectTestVfsIdentity(identity), preview1, { profile })
  try {
    const sibling = connectTestVfsIdentity(createSiblingVfsIdentity(identity))
    const lane = createKernelLane(sibling, preview1, {
      sibling: true,
      profile,
      inheritedRoot: true,
      onRequest: (opcode) => requests.push(opcode),
    })
    try {
      body(lane, requests)
    } finally {
      lane.dispose()
    }
  } finally {
    first.dispose()
  }
}

const count = (requests: readonly number[], opcode: number) =>
  requests.filter((sent) => sent === opcode).length

test("creating files asks once for the inherited root and never for the new file's kind", () => {
  withInheritedRoot((lane, requests) => {
    open(lane, "/a", O_CREAT)
    requests.length = 0
    // Each new file ends the validity of every stat the lane kept.
    for (const name of ["/b", "/c", "/d"]) open(lane, name, O_CREAT)
    expect(count(requests, VfsOpcode.OPENAT)).toBe(3)
    expect(count(requests, VfsOpcode.FSTAT)).toBe(0)
  })
})

test("an open reports what it opened", () => {
  withInheritedRoot((lane) => {
    const kindOf = (fd: number) => {
      const resource = lane.wasi.descriptors.get(fd)!.resource
      if (!("handle" in resource)) throw new Error(`fd ${fd} is not a file or directory`)
      return lane.fs.openedKind(resource.handle as number)
    }
    expect(kindOf(open(lane, "/file", O_CREAT))).toBe(NodeKinds.FILE)
    expect(kindOf(open(lane, "/", O_DIRECTORY))).toBe(NodeKinds.DIRECTORY)
  })
})
