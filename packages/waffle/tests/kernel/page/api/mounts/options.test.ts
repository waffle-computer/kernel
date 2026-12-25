/** Wrong mounts are refused before anything starts, and what is right is copied then. */
import { expect, test } from "bun:test"
import {
  type FolderOrder,
  mountOrder,
  readMounts,
} from "../../../../../kernel/page/api/mounts/options.ts"
import { NotBuiltYet } from "../../../../../kernel/page/api/not-built.ts"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import type { MountSpec } from "../../../../../kernel/page/types/mounts.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { VfsError, VfsErrorCode } from "../../../../../vfs/runtime-error.ts"

const TOP = { at: "/", type: "tmpfs" } as const
const DISK_TOP = { at: "/", type: "diskfs" } as const
const thrownBy = (work: () => unknown): unknown => {
  try {
    return work()
  } catch (error) {
    return error
  }
}

test("a list begins with the root, which is what the storage says", () => {
  const wrong: readonly RuntimeOptions[] = [
    { mounts: [] },
    { mounts: [{ at: "/tmp", type: "tmpfs" }] },
    { mounts: [DISK_TOP] },
    { mounts: [{ at: "/", type: "procfs" }] },
    { mounts: [TOP], filesystem: { storage: "opfs" } },
  ]
  for (const options of wrong) {
    const error = thrownBy(() => createRuntime(options))
    expect(error).toBeInstanceOf(VfsError)
    expect(error).toMatchObject({ code: VfsErrorCode.InvalidVfsSettings })
    // It has left the page to others.
    expect(runtimeAvailability().state).toBe("free")
  }
  expect(readMounts({ mounts: [TOP] }, false).given).toEqual([])
  expect(readMounts({ mounts: [DISK_TOP] }, true).given).toEqual([])
})
test("what is said of the runtime counts before what is said of its files", () => {
  const filesystem = { mounts: [], filesystemBudget: { tmpfsBytes: 1 } }
  const plan = readMounts({ mounts: [TOP], filesystemBudget: { tmpfsBytes: 2 }, filesystem }, false)
  expect(plan).toEqual({ given: [], rootMode: undefined, budgetBytes: 2 })
  expect(readMounts({ filesystem: { filesystemBudget: { tmpfsBytes: 1 } } }, false)).toEqual({
    given: undefined,
    rootMode: undefined,
    budgetBytes: 1,
  })
})
test.each([-1, 0.5, Infinity, NaN])("%p is no number of bytes and no mode", (bytes) => {
  const errno = Errno.EINVAL
  const budget = { filesystemBudget: { tmpfsBytes: bytes } }
  expect(thrownBy(() => readMounts(budget, false))).toMatchObject({ errno })
  const at = "/a"
  expect(thrownBy(() => mountOrder({ at, type: "tmpfs", maxBytes: bytes }))).toMatchObject({
    errno,
  })
  expect(thrownBy(() => mountOrder({ at, type: "tmpfs", rootMode: bytes }))).toMatchObject({
    errno,
  })
})
test.each([
  [{ at: "/", type: "tmpfs" }, Errno.EBUSY],
  [{ at: "/a/..", type: "tmpfs" }, Errno.EBUSY],
  [{ at: "", type: "tmpfs" }, Errno.ENOENT],
  [new Uint8Array(0), Errno.ENOENT],
  [{ at: "a", type: "tmpfs" }, Errno.EINVAL],
  [{ at: "/a\0b", type: "tmpfs" }, Errno.EINVAL],
  [{ at: "/a\uD800", type: "tmpfs" }, Errno.EINVAL],
  [{ at: "/a", type: "diskfs" }, Errno.ENOTSUP],
  [{ at: "/a", type: "procfs" }, Errno.ENOTSUP],
  [{ at: "/proc", type: "devfs" }, Errno.ENOTSUP],
  [{ at: "/usr/share/zoneinfo", type: "zoneinfofs" }, Errno.ENOTSUP],
  [{ at: "/", type: "host", hostPath: "/b" }, Errno.EBUSY],
  [{ at: "/a", type: "host" }, Errno.EINVAL],
  [{ at: "/a", type: "host", hostPath: "b" }, Errno.EINVAL],
  [{ at: "/a", type: "host", hostPath: "/b\0c" }, Errno.EINVAL],
  [{ at: "/a", type: "host", hostPath: "/b", readOnly: "no" }, Errno.EINVAL],
  [{ at: "/a", type: "host", hostPath: "/b", owner: null }, Errno.EINVAL],
  [{ at: "/a", type: "host", hostPath: "/b", owner: { uid: 1 } }, Errno.EINVAL],
  [{ at: "/a", type: "host", hostPath: "/b", owner: { uid: 1, gid: -1 } }, Errno.EINVAL],
  [{ at: "/a", type: "host", hostPath: "/b", owner: { uid: 2 ** 32 - 1, gid: 1 } }, Errno.EINVAL],
  [{ at: "/a", type: "ramfs" }, Errno.EINVAL],
] as const)("%p is refused", (spec, errno) => {
  const given = spec instanceof Uint8Array ? { at: spec, type: "tmpfs" } : spec
  expect(thrownBy(() => mountOrder(given as MountSpec))).toMatchObject({ errno })
})
test("a folder of the computer belongs to the usual user, and what is said of it is copied", () => {
  const spec = { at: "/a", type: "host", hostPath: "/b" } as const
  const usual: FolderOrder = {
    type: "host",
    place: "/a",
    isMade: false,
    hostPath: "/b",
    readOnly: false,
    noexec: false,
    crossMounts: false,
    owner: { uid: 1000, gid: 1000 },
  }
  expect(mountOrder(spec)).toEqual(usual)
  const owner = { uid: 1, gid: 2 }
  const order = mountOrder({ ...spec, readOnly: true, noexec: true, crossMounts: true, owner })
  owner.uid = 0
  const said = { readOnly: true, noexec: true, crossMounts: true, owner: { uid: 1, gid: 2 } }
  expect(order).toEqual({ ...usual, ...said })
})
test("what a mount can't do yet says so", () => {
  const later: readonly (() => unknown)[] = [
    () => mountOrder({ at: "/a", type: "tmpfs", noexec: true }),
    () => readMounts({ mounts: [{ ...TOP, noexec: true }] }, false),
    () => readMounts({ mounts: [{ ...TOP, maxBytes: 1 }] }, false),
  ]
  for (const work of later) expect(thrownBy(work)).toBeInstanceOf(NotBuiltYet)
})
test("a path in bytes is copied, and is the same as in text", () => {
  const at = new TextEncoder().encode("/é")
  const order = mountOrder({ at, type: "tmpfs", maxBytes: 5 })
  expect(order).toEqual(mountOrder({ at: "/é", type: "tmpfs", maxBytes: 5 }))
  at.fill(0)
  expect(order).toEqual({ type: "tmpfs", place: "/Ã©", isMade: false, mode: 0o755, maxBytes: 5 })
})
