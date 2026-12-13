import { afterEach, expect, test } from "bun:test"
import { EBADF, EIO, ENOTCAPABLE, ESTALE, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { FilesystemError, type FileHandle } from "../core/filesystem.js"
import { RIGHT_FD_FDSTAT_SET_FLAGS, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { Fdstat } from "../core/wasi/layout.js"
import { O_CREAT } from "../core/wasi/preview1-flags.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import { dup2Slot } from "../vfs/transport/slot-description.js"
import { atomicHost } from "./fixtures/wasi-atomic-host.js"
import { TestVfs } from "./vfs-test-fs.js"

const OUT = 64
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const release of cleanup.splice(0).toReversed()) release()
})

class RacingFs extends TestVfs {
  readonly reads: FileHandle[] = []
  beforeFlags?: () => void
  beforeSet: (() => void) | undefined

  override setFileFlags(handle: FileHandle, flags: number) {
    // The replacement must not acquire the current call's grant before F_SETFL does.
    if (this.beforeSet) this.client.withGrantRights([], this.beforeSet)
    return super.setFileFlags(handle, flags)
  }

  override getFileFlags(handle: FileHandle) {
    this.reads.push(handle)
    if (this.reads.length === 1) this.beforeFlags?.()
    return super.getFileFlags(handle)
  }
}

function fixture(guestClient = VfsGuestClient, rights = RIGHT_FD_READ) {
  const fs = new RacingFs({ guestClient })
  cleanup.push(() => fs.close())
  const host = atomicHost(fs)
  cleanup.push(() => host.wasi.descriptors.dispose())
  const { fd, error } = host.open("target", O_CREAT)
  expect(error).toBe(SUCCESS)
  const source = host.open("source", O_CREAT, FDFLAG_NONBLOCK)
  expect(source.error).toBe(SUCCESS)
  expect(host.calls.fd_fdstat_set_rights!(source.fd, rights, 0n)).toBe(SUCCESS)
  // Move the kernel slot without updating the calling thread's cached descriptor.
  const replace = () => dup2Slot(fs.client, source.fd, fd, { move: true })
  return { ...host, fs, fd, replace }
}

test("fd_fdstat_get retries the replacement handle and reports its flags and rights", () => {
  const { fs, fd, calls, replace, view } = fixture()
  fs.beforeFlags = () => {
    replace()
    throw new FilesystemError(ESTALE)
  }
  expect(calls.fd_fdstat_get!(fd, OUT)).toBe(SUCCESS)
  expect(fs.reads).toHaveLength(2)
  expect(fs.reads[1]).not.toBe(fs.reads[0])
  expect(view().getUint16(OUT + Fdstat.Flags, true)).toBe(FDFLAG_NONBLOCK)
  expect(view().getBigUint64(OUT + Fdstat.RightsBase, true)).toBe(RIGHT_FD_READ)
})

test("fd_fdstat_get retries when the slot snapshot misses and F_GETFL refuses the old handle", () => {
  let miss = false
  class MissingSnapshotClient extends VfsGuestClient {
    override readSlot(fd: number) {
      if (!miss) return super.readSlot(fd)
      miss = false
      return undefined
    }
  }
  const { fs, fd, calls, replace, view } = fixture(MissingSnapshotClient)
  fs.beforeFlags = () => {
    replace()
    miss = true
  }
  expect(calls.fd_fdstat_get!(fd, OUT)).toBe(SUCCESS)
  expect(fs.reads).toHaveLength(2)
  expect(view().getBigUint64(OUT + Fdstat.RightsBase, true)).toBe(RIGHT_FD_READ)
})

test("fd_fdstat_get returns EBADF when the stale slot is gone", () => {
  const { fs, fd, calls, wasi } = fixture()
  fs.beforeFlags = () => {
    fs.client.closeFdSync(fd)
    throw new FilesystemError(ESTALE)
  }
  expect(calls.fd_fdstat_get!(fd, OUT)).toBe(EBADF)
  expect(fs.reads).toHaveLength(1)
  expect(wasi.descriptors.peek(fd)).toBeUndefined()
})

test("fd_fdstat_get stops when the failed binding is still current", () => {
  const { fs, fd, calls } = fixture()
  fs.beforeFlags = () => {
    throw new FilesystemError(ESTALE)
  }
  expect(calls.fd_fdstat_get!(fd, OUT)).toBe(EBADF)
  expect(fs.reads).toHaveLength(1)
})

test("fd_fdstat_get preserves other filesystem errors", () => {
  const { fs, fd, calls } = fixture()
  fs.beforeFlags = () => {
    throw new FilesystemError(EIO)
  }
  expect(calls.fd_fdstat_get!(fd, OUT)).toBe(EIO)
  expect(fs.reads).toHaveLength(1)
})

test("fd_fdstat_set_rights rechecks the replacement grant after a refused narrowing", () => {
  let beforeNarrow: (() => void) | undefined
  class RacingClient extends VfsGuestClient {
    override invokeSync(...args: Parameters<VfsGuestClient["invokeSync"]>) {
      if (args[0] === VfsOpcode.NARROW_GRANT) beforeNarrow?.()
      return super.invokeSync(...args)
    }
  }
  const { fd, calls, replace } = fixture(RacingClient)
  beforeNarrow = replace
  expect(calls.fd_fdstat_set_rights!(fd, RIGHT_FD_WRITE, 0n)).toBe(ENOTCAPABLE)
})

test("fd_fdstat_set_flags retries a refused flag change on the new description", () => {
  const { fs, fd, calls, replace, view } = fixture(VfsGuestClient, RIGHT_FD_FDSTAT_SET_FLAGS)
  fs.beforeSet = () => {
    fs.beforeSet = undefined
    replace()
  }
  expect(calls.fd_fdstat_set_flags!(fd, 0)).toBe(SUCCESS)
  expect(calls.fd_fdstat_get!(fd, OUT)).toBe(SUCCESS)
  expect(view().getUint16(OUT + Fdstat.Flags, true)).toBe(0)
})
