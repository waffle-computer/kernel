import { expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { EBADF, SUCCESS } from "../core/control/errno.js"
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

function openErrno(lane: KernelLane, name: string, oflags = 0): number {
  const path = new TextEncoder().encode(name)
  new Uint8Array(lane.memory.buffer, PATH, path.length).set(path)
  const flags = [oflags, RIGHTS_ALL, RIGHTS_ALL, 0, FD_OUT]
  return lane.call("path_open", WASI_AT_FDCWD, 0, PATH, path.length, ...flags)
}

function open(lane: KernelLane, name: string, oflags = 0): number {
  expect(openErrno(lane, name, oflags)).toBe(SUCCESS)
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

const ROOT = { at: "/", type: "tmpfs" } as const

/** Runs `body` on a lane that inherited its root, on a kernel whose mounts the test changes. */
async function withPageMounts(
  body: (lane: KernelLane, fs: SharedFilesystem, requests: number[]) => Promise<void>,
): Promise<void> {
  const fs = new SharedFilesystem({ storage: "memory", mounts: [ROOT] })
  const requests: number[] = []
  const lanes: KernelLane[] = []
  try {
    await fs.ready()
    const identity = fs.createIdentity()
    const first = { client: fs.connect(identity), dispose() {} }
    lanes.push(createKernelLane(first, preview1, { profile }))
    const second = { client: fs.connectSibling(identity), dispose() {} }
    const lane = createKernelLane(second, preview1, {
      sibling: true,
      profile,
      inheritedRoot: true,
      onRequest: (opcode) => requests.push(opcode),
    })
    lanes.push(lane)
    await body(lane, fs, requests)
  } finally {
    for (const lane of lanes.toReversed()) lane.dispose()
    await fs.dispose()
  }
}

test("an inherited root stops being the root once the page replaces it", async () => {
  await withPageMounts(async (lane, fs) => {
    open(lane, "/before", O_CREAT)
    const old = fs.mounts.list().find((mount) => new TextDecoder().decode(mount.at) === "/")
    await fs.mounts.unmount(old!.id, { detach: true })
    expect(openErrno(lane, "/before")).toBe(EBADF)
    await fs.mounts.mount(ROOT)
    const root = await fs.root("/")
    const after = await root.open("after", { access: "write", create: true })
    await after.close()
    expect(openErrno(lane, "/after")).toBe(EBADF)
    expect(openErrno(lane, "/created", O_CREAT)).toBe(EBADF)
    const pages = await Array.fromAsync(root.readdir("."))
    const names = pages.flat().map((entry) => entry.name)
    expect(names.map((name) => new TextDecoder().decode(name))).toEqual(["after"])
    await root.close()
  })
})

test("a mount below the root leaves the kept answer alone", async () => {
  await withPageMounts(async (lane, fs, requests) => {
    open(lane, "/before", O_CREAT)
    const child = await fs.mounts.mount({ at: "/child", type: "tmpfs", createMountPoint: true })
    await fs.mounts.unmount(child.id)
    requests.length = 0
    open(lane, "/after", O_CREAT)
    expect(count(requests, VfsOpcode.FSTAT)).toBe(0)
  })
})
