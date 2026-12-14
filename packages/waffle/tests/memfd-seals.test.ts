import { afterEach, describe, expect, test } from "bun:test"
import { createRuntime } from "../index.js"
import {
  FileSeal,
  MEMFD_NAME_MAX,
  MemfdFlag,
  MMAP_SHARED_PAGE_BYTES,
} from "../core/wasi/memfd-seals.js"
import { RIGHT_FD_READ } from "../core/rights.js"
import { Errno } from "../vfs/errno.js"
import { OpenAccess } from "../core/open-access.js"
import { FcntlFdCmd } from "../vfs/transport/index.js"
import { NarrowGrantFlag, VfsOpcode } from "../vfs/transport/lane-layout.js"
import {
  guestFdAddSeals,
  guestFdGetSeals,
  guestMemfdCreate,
  guestMmapSharedAttach,
  guestMmapSharedDetach,
} from "../vfs/transport/guest-client-shared.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { createSingleProducerVfsHarness, expectVfsErrno } from "./fixtures/shared-mmap-harness.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn().catch(() => {})
  }
})

async function openHarness() {
  const h = await createSingleProducerVfsHarness()
  cleanups.push(h.close)
  return h
}

describe("memfd_create, Linux file seals, and /dev/shm", () => {
  test("memfd_create enforces flags, MFD_CLOEXEC, default F_SEAL_SEAL, name limit, and tmpfs budget", async () => {
    const { guest, budget } = await openHarness()

    // Unknown flag bit -> EINVAL.
    await expectVfsErrno(guestMemfdCreate(guest, "bad-flag", 0x0004), Errno.EINVAL)

    // Name length > 249 -> EINVAL; exactly 249 succeeds.
    await expectVfsErrno(guestMemfdCreate(guest, "x".repeat(MEMFD_NAME_MAX + 1), 0), Errno.EINVAL)
    const maxNameFd = await guestMemfdCreate(guest, "x".repeat(MEMFD_NAME_MAX), 0)
    expect(maxNameFd).toBeGreaterThanOrEqual(0)
    await guest.closeFd(maxNameFd)
    const afterMemfdMountInit = budget.used

    // Without MFD_ALLOW_SEALING: starts with F_SEAL_SEAL and rejects further seals with EPERM.
    const lockedFd = await guestMemfdCreate(guest, "locked", MemfdFlag.CLOEXEC)
    expect(await guestFdGetSeals(guest, lockedFd)).toBe(FileSeal.SEAL)
    await expectVfsErrno(guestFdAddSeals(guest, lockedFd, FileSeal.SHRINK), Errno.EPERM)
    const cloexecFlags = await guest.fcntlFd(lockedFd, FcntlFdCmd.F_GETFD)
    expect(cloexecFlags & 1n).toBe(1n)

    // Without MFD_CLOEXEC: FD_CLOEXEC is clear.
    const openFd = await guestMemfdCreate(guest, "sealable", MemfdFlag.ALLOW_SEALING)
    expect(await guestFdGetSeals(guest, openFd)).toBe(0)
    expect((await guest.fcntlFd(openFd, FcntlFdCmd.F_GETFD)) & 1n).toBe(0n)

    // Write bytes into memfd -> charged to tmpfs budget, reclaimed after close.
    const payload = enc.encode("hello memfd")
    expect(await guest.write(openFd, payload)).toBe(payload.byteLength)
    const readBack = new Uint8Array(payload.byteLength)
    expect(await guest.read(openFd, readBack, 0n)).toBe(payload.byteLength)
    expect(dec.decode(readBack)).toBe("hello memfd")
    expect(budget.used).toBeGreaterThan(afterMemfdMountInit)

    await guest.closeFd(lockedFd)
    await guest.closeFd(openFd)
    expect(budget.used).toBe(afterMemfdMountInit)
  })

  test("fd_get_seals and fd_add_seals enforce sealability, unknown bits, read-only FD, F_SEAL_SEAL, and EBUSY", async () => {
    const { guest } = await openHarness()

    // Non-sealable ordinary tmpfs file returns EINVAL.
    const regularFd = await guest.open("/regular.bin", {
      access: OpenAccess.READWRITE,
      create: true,
    })
    await expectVfsErrno(guestFdGetSeals(guest, regularFd), Errno.EINVAL)
    await expectVfsErrno(guestFdAddSeals(guest, regularFd, FileSeal.SHRINK), Errno.EINVAL)
    await guest.closeFd(regularFd)

    const fd = await guestMemfdCreate(guest, "seals-check", MemfdFlag.ALLOW_SEALING)
    await guest.ftruncate(fd, 4096n)

    // Unknown seal bit -> EINVAL.
    await expectVfsErrno(guestFdAddSeals(guest, fd, 0x20), Errno.EINVAL)

    // Read-only FD on a sealable memfd: fd_get_seals succeeds, fd_add_seals fails with EPERM.
    const roFd = await guest.dup(fd)
    const narrowed = await guest.invokeAsync(
      VfsOpcode.NARROW_GRANT,
      NarrowGrantFlag.KERNEL_RIGHTS,
      BigInt(roFd),
      RIGHT_FD_READ,
      0n,
    )
    expect(narrowed.errno).toBe(0)
    expect(await guestFdGetSeals(guest, roFd)).toBe(0)
    await expectVfsErrno(guestFdAddSeals(guest, roFd, FileSeal.SHRINK), Errno.EPERM)
    await guest.closeFd(roFd)

    // Verify F_SEAL_WRITE returns EBUSY while a writable MAP_SHARED mapping is active.
    const mapId = await guestMmapSharedAttach(guest, fd, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    await expectVfsErrno(guestFdAddSeals(guest, fd, FileSeal.WRITE), Errno.EBUSY)

    // F_SEAL_FUTURE_WRITE succeeds while mapped, blocks future VFS writes & new MAP_SHARED,
    // while keeping the existing mapping detachable.
    await guestFdAddSeals(guest, fd, FileSeal.FUTURE_WRITE)
    expect(await guestFdGetSeals(guest, fd)).toBe(FileSeal.FUTURE_WRITE)
    await expectVfsErrno(guest.write(fd, enc.encode("nope"), 0n), Errno.EPERM)
    await expectVfsErrno(
      guestMmapSharedAttach(guest, fd, MMAP_SHARED_PAGE_BYTES, MMAP_SHARED_PAGE_BYTES, 0n),
      Errno.EPERM,
    )
    await guestMmapSharedDetach(guest, mapId)

    // After unmap, F_SEAL_WRITE now succeeds; F_SEAL_SEAL locks further sealing.
    await guestFdAddSeals(guest, fd, FileSeal.WRITE | FileSeal.SEAL)
    expect(await guestFdGetSeals(guest, fd)).toBe(
      FileSeal.FUTURE_WRITE | FileSeal.WRITE | FileSeal.SEAL,
    )
    await expectVfsErrno(guestFdAddSeals(guest, fd, FileSeal.SHRINK), Errno.EPERM)
    await guest.closeFd(fd)
  })

  test("enforces F_SEAL_SHRINK, F_SEAL_GROW, and F_SEAL_WRITE across write and ftruncate", async () => {
    const { guest } = await openHarness()
    const fd = await guestMemfdCreate(guest, "size-seals", MemfdFlag.ALLOW_SEALING)
    await guest.write(fd, enc.encode("abcdefgh"), 0n)

    // F_SEAL_SHRINK: blocks shrinking truncate, allows growing truncate and in-range writes.
    await guestFdAddSeals(guest, fd, FileSeal.SHRINK)
    await expectVfsErrno(guest.ftruncate(fd, 4n), Errno.EPERM)
    await guest.ftruncate(fd, 16n)
    expect((await guest.fstat(fd)).size).toBe(16n)
    await guest.write(fd, enc.encode("Z"), 0n)

    // F_SEAL_GROW: blocks growing truncate and non-empty writes past EOF, allows zero-byte writes
    // past EOF and in-range overwrites.
    await guestFdAddSeals(guest, fd, FileSeal.GROW)
    await expectVfsErrno(guest.ftruncate(fd, 32n), Errno.EPERM)
    await expectVfsErrno(guest.write(fd, enc.encode("overflow"), 12n), Errno.EPERM)
    expect(await guest.write(fd, new Uint8Array(0), 64n)).toBe(0)
    await guest.write(fd, enc.encode("ok"), 10n)
    expect((await guest.fstat(fd)).size).toBe(16n)

    // F_SEAL_WRITE: blocks all writes, truncates (even same size), and new writable MAP_SHARED.
    await guestFdAddSeals(guest, fd, FileSeal.WRITE)
    await expectVfsErrno(guest.write(fd, enc.encode("x"), 0n), Errno.EPERM)
    await expectVfsErrno(guest.ftruncate(fd, 16n), Errno.EPERM)
    await expectVfsErrno(
      guestMmapSharedAttach(guest, fd, 0, MMAP_SHARED_PAGE_BYTES, 0n),
      Errno.EPERM,
    )
    await guest.closeFd(fd)
  })

  test("/dev/shm exists as a 01777 tmpfs mount at VFS boot and supports create/read/unlink", async () => {
    const storage = installFakeBrowserStorage()
    const Kernel = kernelWorkerClass()
    const fake = new Kernel()
    const runtime = createRuntime({
      workers: { fs: () => fake as unknown as Worker },
    })
    cleanups.push(async () => {
      try {
        await runtime.dispose()
      } finally {
        storage.restore()
      }
    })

    await runtime.filesystem.ready()
    const shmStat = await runtime.filesystem.stat("/dev/shm")
    expect(shmStat?.kind).toBe("dir")
    expect((shmStat?.mode ?? 0) & 0o7777).toBe(0o1777)

    await runtime.filesystem.writeFile("/dev/shm/frame-0", enc.encode("shm-ok"))
    const read = await runtime.filesystem.readFile("/dev/shm/frame-0")
    expect(dec.decode(read)).toBe("shm-ok")
    expect(await runtime.filesystem.remove("/dev/shm/frame-0")).toBe(true)
    expect(await runtime.filesystem.stat("/dev/shm/frame-0")).toBeUndefined()
  })
})
