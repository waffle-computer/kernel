import { expect, test } from "bun:test"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { WASI_AT_FDCWD as CWD } from "../core/wasi/constants.js"
import { O_DIRECTORY, O_TRUNC, LOOKUP_SYMLINK_FOLLOW } from "../core/wasi/preview1-flags.js"
import {
  RIGHTS_ALL,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_PATH_OPEN,
  RIGHT_PATH_RENAME_TARGET,
  RIGHT_PATH_RENAME_SOURCE,
  RIGHT_PATH_FILESTAT_GET,
} from "../core/rights.js"
import { EBADF, EBUSY, EEXIST, EISDIR, ENOTCAPABLE, EPERM } from "../core/control/errno.js"
import { RUNTIME_FD_BASE } from "../core/fd-numbering.js"
import { createSiblingVfsIdentity } from "../vfs/runtime-bridge.js"
import { Errno } from "../vfs/errno.js"
import { FcntlFdCmd, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import { guestModule } from "./fixtures/publication-wasm.js"
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js"

const root = 3
const first = 256
const second = 512
const out = 1024
const buf = 2048
const capacity = 256
const readOnly = RIGHT_FD_READ | RIGHT_PATH_FILESTAT_GET | RIGHT_PATH_OPEN
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const file = "/tmp/file"
const devNull = "/dev/null"
const hosts = "/etc/hosts"
const i32 = "i32"
const i64 = "i64"
const args = (name: string, count: number) => ({
  name,
  parameters: Array.from({ length: count }, (): typeof i32 => i32),
})
const preview = guestModule("wasi_snapshot_preview1", [
  { name: "path_open", parameters: [i32, i32, i32, i32, i32, i64, i64, i32, i32] },
  args("path_create_directory", 3),
  args("path_remove_directory", 3),
  args("path_unlink_file", 3),
  args("path_rename", 6),
  args("path_link", 7),
  args("path_filestat_get", 5),
  args("fd_close", 1),
  args("fd_renumber", 2),
  args("path_symlink", 5),
  args("fd_read", 4),
])
const profile = guestModule("runtime_fs", [
  args("chdir", 2),
  args("fchdir", 1),
  args("getcwd", 3),
  args("path_probe", 5),
  args("path_access", 5),
  args("path_realpath", 6),
  { name: "path_truncate", parameters: [i32, i32, i32, i64] },
])
function put(l: KernelLane, value: string, ptr = first) {
  const bytes = encoder.encode(value)
  new Uint8Array(l.memory.buffer, ptr, bytes.length).set(bytes)
  return bytes.length
}
function value(l: KernelLane) {
  return new DataView(l.memory.buffer).getUint32(out, true)
}
function output(l: KernelLane) {
  return decoder.decode(new Uint8Array(l.memory.buffer, buf, value(l)))
}
function open(l: KernelLane, path: string, flags = 0, base = RIGHT_FD_READ, dir = CWD) {
  const errno = l.call(
    "path_open",
    dir,
    LOOKUP_SYMLINK_FOLLOW,
    first,
    put(l, path),
    flags,
    base,
    0n,
    0,
    out,
  )
  return errno ? -errno : value(l)
}
function read(l: KernelLane, fd: number) {
  const view = new DataView(l.memory.buffer)
  view.setUint32(first, buf, true)
  view.setUint32(first + 4, capacity, true)
  expect(l.call("fd_read", fd, first, 1, out)).toBe(0)
  return output(l)
}
function rename(l: KernelLane, from: string, to: string, dir = CWD) {
  return l.call("path_rename", CWD, first, put(l, from), dir, second, put(l, to, second))
}
function run(check: (l: KernelLane, sibling: () => KernelLane) => void, admitted = true) {
  const id = createTestVfsIdentity()
  const l = createKernelLane(connectTestVfsIdentity(id), preview, admitted ? { profile } : {})
  const lanes = [l]
  const sibling = () => {
    const other = createKernelLane(connectTestVfsIdentity(createSiblingVfsIdentity(id)), preview, {
      sibling: true,
      profile,
      inheritedRoot: true,
    })
    lanes.push(other)
    return other
  }
  try {
    for (const name of ["tmp", "decoy", "decoy/tmp"])
      expect(l.call("path_create_directory", root, first, put(l, name))).toBe(0)
    l.fs.writeFile(file, encoder.encode("original"))
    l.fs.writeFile("/decoy/tmp/file", encoder.encode("wrong"))
    check(l, sibling)
  } finally {
    while (lanes.length) lanes.pop()!.dispose()
  }
}
function verifyPaths(l: KernelLane) {
  expect(l.profileCall("chdir", first, put(l, "/tmp"))).toBe(0)
  const source = open(l, file)
  expect(read(l, source)).toBe("original")
  expect(read(l, open(l, "file"))).toBe("original")
  expect(read(l, open(l, `/dev/fd/${source}`))).toBe("original")
  expect(read(l, open(l, hosts))).toContain("localhost")
  expect(open(l, devNull)).toBeGreaterThan(0)
  expect(l.call("path_filestat_get", CWD, 0, first, put(l, "/"), out)).toBe(0)
  expect(l.profileCall("path_access", CWD, first, put(l, "/"), 0, LOOKUP_SYMLINK_FOLLOW)).toBe(0)
  const directory = open(l, "/", O_DIRECTORY, RIGHTS_ALL)
  expect(directory).toBeGreaterThan(0)
  expect(l.profileCall("path_realpath", CWD, first, put(l, "/tmp/link"), buf, capacity, out)).toBe(
    0,
  )
  expect(output(l)).toBe(file)
  for (const paths of ["missing\0/tmp/file\0", "/missing\0file\0"]) {
    expect(l.profileCall("path_probe", CWD, first, put(l, paths), 1, out)).toBe(0)
    expect(value(l)).toBe(1)
  }
  expect(l.profileCall("fchdir", directory)).toBe(0)
  expect(l.profileCall("getcwd", buf, capacity, out)).toBe(0)
  expect(output(l)).toBe("/")
}
for (const replace of [false, true]) {
  test(`root paths survive ${replace ? "dup2" : "close"} without a runtime root slot`, () =>
    run((l, sibling) => {
      const other = sibling()
      const dir = open(l, "/decoy", O_DIRECTORY, RIGHTS_ALL)
      expect(
        l.call("path_symlink", first, put(l, "file"), CWD, second, put(l, "/tmp/link", second)),
      ).toBe(0)
      if (replace) expect(l.wasi.descriptors.dupTo(dir, root, false)).toBe(root)
      else expect(l.call("fd_close", root)).toBe(0)
      for (const lane of [l, other, sibling()]) {
        verifyPaths(lane)
        const band = lane.fs.client.invokeSync(
          VfsOpcode.FCNTL_FD,
          FcntlFdCmd.F_GETFD,
          BigInt(RUNTIME_FD_BASE),
          0n,
          0n,
        )
        expect(band.errno).toBe(Errno.EBADF)
      }
      expect(rename(l, file, "moved", dir)).toBe(0)
      expect(read(l, open(l, "/decoy/moved"))).toBe("original")
      expect(read(l, open(l, "/decoy/tmp/file"))).toBe("wrong")
    }))
}
test("root-only mutations preserve POSIX errors", () =>
  run((l) => {
    for (const path of ["/", "///"]) {
      const len = put(l, path)
      expect(l.profileCall("path_truncate", CWD, first, len, 0n)).toBe(EISDIR)
      expect(l.call("path_unlink_file", CWD, first, len)).toBe(EISDIR)
      expect(l.call("path_remove_directory", CWD, first, len)).toBe(EBUSY)
      expect(l.call("path_create_directory", CWD, first, len)).toBe(EEXIST)
      expect(rename(l, path, "/x")).toBe(EBUSY)
      expect(rename(l, file, path)).toBe(EBUSY)
      expect(
        l.call("path_link", CWD, 0, first, put(l, path), CWD, second, put(l, "/new", second)),
      ).toBe(EPERM)
    }
  }))
test("a slash is refused before ordinary and device lookup", () => {
  run((l) => expect(open(l, devNull, 0, RIGHT_FD_READ, root)).toBe(-EPERM))
  run((l) => {
    expect(() => installLibcProfile(l.wasi, true)).toThrow("missing inherited root grant")
    expect(l.wasi.descriptors.readRootGrant()).toBeUndefined()
    expect(open(l, hosts)).toBe(-EPERM)
    expect(open(l, "tmp/file")).toBe(-EBADF)
  }, false)
})
test("attenuation follows renumber and close across existing and later siblings", () =>
  run((l, sibling) => {
    const other = sibling()
    const target = 9
    expect(l.wasi.descriptors.dupTo(root, target, false)).toBe(target)
    expect(l.call("fd_renumber", root, target)).toBe(0)
    expect(l.wasi.descriptors.setRights(target, readOnly, RIGHT_FD_READ)).toBe(0)
    expect(l.wasi.descriptors.setRights(target, RIGHTS_ALL, RIGHTS_ALL)).toBe(ENOTCAPABLE)
    expect(l.call("fd_close", target)).toBe(0)
    for (const lane of [l, other, sibling()]) {
      expect(read(lane, open(lane, file))).toBe("original")
      expect(open(lane, devNull, 0, RIGHT_FD_WRITE)).toBe(-ENOTCAPABLE)
      expect(rename(lane, file, "/moved")).toBe(ENOTCAPABLE)
    }
  }))
for (const dropRoot of [true, false]) {
  test(`mixed rename checks the ${dropRoot ? "root" : "directory"} operand`, () =>
    run((l) => {
      const dir = open(l, "/decoy", O_DIRECTORY, RIGHTS_ALL)
      const fd = dropRoot ? root : dir
      const d = l.wasi.descriptors.get(fd)!
      const bit = dropRoot ? RIGHT_PATH_RENAME_SOURCE : RIGHT_PATH_RENAME_TARGET
      expect(l.wasi.descriptors.setRights(fd, d.rightsBase & ~bit, d.rightsInheriting)).toBe(0)
      expect(l.call("fd_close", root)).toBe(0)
      expect(rename(l, file, "moved", dir)).toBe(ENOTCAPABLE)
      expect(read(l, open(l, file))).toBe("original")
    }))
}
for (const opcode of [VfsOpcode.OPENAT, VfsOpcode.INSTALL_ENDPOINT]) {
  test(`a sibling narrowing before opcode ${opcode} prevents the effect`, () =>
    run((l, sibling) => {
      const b = sibling()
      const client = b.fs.client
      const invoke = client.invokeSync.bind(client)
      let changed = false
      client.invokeSync = (op, ...rest) => {
        if (op === opcode && !changed) {
          changed = true
          expect(l.wasi.descriptors.setRights(root, RIGHT_PATH_OPEN, RIGHT_FD_READ)).toBe(0)
        }
        return invoke(op, ...rest)
      }
      const slots = client.listSlots()
      const errno =
        opcode === VfsOpcode.OPENAT
          ? -open(b, file, O_TRUNC, RIGHT_FD_WRITE)
          : -open(b, devNull, 0, RIGHT_FD_WRITE)
      expect(client.listSlots()).toEqual(slots)
      expect(changed).toBe(true)
      expect(errno).toBe(ENOTCAPABLE)
      expect(b.profileCall("getcwd", buf, capacity, out)).toBe(0)
      expect(output(b)).toBe("/")
      expect(read(l, open(l, file))).toBe("original")
    }))
}
