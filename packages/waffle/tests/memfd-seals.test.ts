import { afterEach, describe, expect, test } from "bun:test"
import { createRuntime } from "../index.js"
import {
  FileSeal,
  MEMFD_NAME_MAX,
  MemfdFlag,
  MMAP_SHARED_PAGE_BYTES,
} from "../core/wasi/memfd-seals.js"
import { RIGHT_FD_ALLOCATE, RIGHT_FD_FILESTAT_SET_SIZE, RIGHT_FD_READ } from "../core/rights.js"
import { Errno } from "../vfs/errno.js"
import { OpenAccess } from "../core/open-access.js"
import { FcntlFdCmd, type VfsGuestClient } from "../vfs/transport/index.js"
import { NarrowGrantFlag, OpenFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js"
import {
  guestFdAddSeals,
  guestFdGetSeals,
  guestMemfdCreate,
  guestMmapSharedAttach,
  guestMmapSharedDetach,
} from "../vfs/transport/guest-client-shared.js"
import { ProcfsDriver } from "../vfs/procfs.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { workerClock } from "../vfs/kernel/kernel-clock.js"
import { kernelProcfsSystem } from "../vfs/worker/kernel-procfs-system.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { procRows } from "./fixtures/proc-rows.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { createSingleProducerVfsHarness, expectVfsErrno } from "./fixtures/shared-mmap-harness.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

async function guestFchmod(guest: VfsGuestClient, fd: number, mode: number): Promise<void> {
  const reply = await guest.invokeAsync(VfsOpcode.FCHMOD, 0, BigInt(fd), BigInt(mode), 0n)
  if (reply.errno !== 0) {
    const { VfsErrnoError } = await import("../vfs/errno.js")
    throw new VfsErrnoError(reply.errno as import("../vfs/errno.js").ErrnoCode, "fchmod failed")
  }
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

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

    // Unknown flag bit -> EINVAL; MFD_HUGETLB -> ENOSYS; MFD_EXEC | MFD_NOEXEC_SEAL -> EINVAL.
    await expectVfsErrno(guestMemfdCreate(guest, "bad-flag", 0x0020), Errno.EINVAL)
    await expectVfsErrno(guestMemfdCreate(guest, "huge", MemfdFlag.HUGETLB), Errno.ENOSYS)
    await expectVfsErrno(
      guestMemfdCreate(guest, "both", MemfdFlag.EXEC | MemfdFlag.NOEXEC_SEAL),
      Errno.EINVAL,
    )
    await expectVfsErrno(
      guestMemfdCreate(
        guest,
        "huge-both",
        MemfdFlag.HUGETLB | MemfdFlag.EXEC | MemfdFlag.NOEXEC_SEAL,
      ),
      Errno.EINVAL,
    )

    // Embedded NUL -> EINVAL; empty and 249-byte names succeed; 250-byte name -> EINVAL.
    await expectVfsErrno(guestMemfdCreate(guest, Uint8Array.of(0x61, 0x00, 0x62), 0), Errno.EINVAL)
    const emptyNameFd = await guestMemfdCreate(guest, "", 0)
    expect(emptyNameFd).toBeGreaterThanOrEqual(0)
    expect((await guest.fstat(emptyNameFd)).mode & 0o777).toBe(0o777)
    await guest.closeFd(emptyNameFd)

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
    await expectVfsErrno(guestFdAddSeals(guest, fd, 0x40), Errno.EINVAL)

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

    // Mixed attenuated grants lacking RIGHT_FD_WRITE (still setting kernel FD_RIGHT_WRITE
    // via ALLOCATE or FILESTAT_SET_SIZE) must not be able to apply F_SEAL_EXEC.
    for (const mixedRights of [
      RIGHT_FD_READ | RIGHT_FD_ALLOCATE,
      RIGHT_FD_READ | RIGHT_FD_FILESTAT_SET_SIZE,
    ]) {
      const mixedFd = await guest.dup(fd)
      const narrowedMixed = await guest.invokeAsync(
        VfsOpcode.NARROW_GRANT,
        NarrowGrantFlag.KERNEL_RIGHTS,
        BigInt(mixedFd),
        mixedRights,
        0n,
      )
      expect(narrowedMixed.errno).toBe(0)
      expect(await guestFdGetSeals(guest, mixedFd)).toBe(0)
      await expectVfsErrno(guestFdAddSeals(guest, mixedFd, FileSeal.EXEC), Errno.EPERM)
      expect(await guestFdGetSeals(guest, fd)).toBe(0)
      await guest.write(fd, enc.encode("still-writable"), 0n)
      await guest.closeFd(mixedFd)
    }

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

  test("MFD_NOEXEC_SEAL, MFD_EXEC, and F_SEAL_EXEC enforce Linux modes, chmod blocks, and W^X sealing", async () => {
    const { guest } = await openHarness()

    // MFD_EXEC without MFD_ALLOW_SEALING: 0777 mode + F_SEAL_SEAL.
    const execLockedFd = await guestMemfdCreate(guest, "exec-locked", MemfdFlag.EXEC)
    expect((await guest.fstat(execLockedFd)).mode & 0o777).toBe(0o777)
    expect(await guestFdGetSeals(guest, execLockedFd)).toBe(FileSeal.SEAL)
    await expectVfsErrno(guestFdAddSeals(guest, execLockedFd, FileSeal.SHRINK), Errno.EPERM)
    await guest.closeFd(execLockedFd)

    // MFD_EXEC | MFD_ALLOW_SEALING: 0777 mode + no initial seals.
    const execSealableFd = await guestMemfdCreate(
      guest,
      "exec-sealable",
      MemfdFlag.EXEC | MemfdFlag.ALLOW_SEALING,
    )
    expect((await guest.fstat(execSealableFd)).mode & 0o777).toBe(0o777)
    expect(await guestFdGetSeals(guest, execSealableFd)).toBe(0)
    await guest.closeFd(execSealableFd)

    // MFD_NOEXEC_SEAL: 0666 mode + F_SEAL_EXEC (and F_SEAL_SEAL clear so further seals work).
    const noexecFd = await guestMemfdCreate(guest, "noexec", MemfdFlag.NOEXEC_SEAL)
    expect((await guest.fstat(noexecFd)).mode & 0o777).toBe(0o666)
    expect(await guestFdGetSeals(guest, noexecFd)).toBe(FileSeal.EXEC)
    // Non-exec chmod allowed, exec bit changes rejected with EPERM.
    await guestFchmod(guest, noexecFd, 0o600)
    expect((await guest.fstat(noexecFd)).mode & 0o777).toBe(0o600)
    await expectVfsErrno(guestFchmod(guest, noexecFd, 0o700), Errno.EPERM)
    await expectVfsErrno(guestFchmod(guest, noexecFd, 0o601), Errno.EPERM)
    expect((await guest.fstat(noexecFd)).mode & 0o777).toBe(0o600)
    // Additional seals can still be added (F_SEAL_SEAL is clear).
    await guestFdAddSeals(guest, noexecFd, FileSeal.SHRINK)
    expect(await guestFdGetSeals(guest, noexecFd)).toBe(FileSeal.EXEC | FileSeal.SHRINK)
    await guest.closeFd(noexecFd)

    // F_SEAL_EXEC W^X on executable inode: EBUSY while writable MAP_SHARED active, then implies
    // SHRINK | GROW | WRITE | FUTURE_WRITE once detached, and blocks clearing exec bits.
    const wxFd = await guestMemfdCreate(guest, "wx", MemfdFlag.ALLOW_SEALING)
    await guest.ftruncate(wxFd, 4096n)
    const mapId = await guestMmapSharedAttach(guest, wxFd, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    await expectVfsErrno(guestFdAddSeals(guest, wxFd, FileSeal.EXEC), Errno.EBUSY)
    expect(await guestFdGetSeals(guest, wxFd)).toBe(0)
    await guestMmapSharedDetach(guest, mapId)

    await guestFdAddSeals(guest, wxFd, FileSeal.EXEC)
    expect(await guestFdGetSeals(guest, wxFd)).toBe(
      FileSeal.EXEC | FileSeal.SHRINK | FileSeal.GROW | FileSeal.WRITE | FileSeal.FUTURE_WRITE,
    )
    await expectVfsErrno(guest.write(wxFd, enc.encode("denied"), 0n), Errno.EPERM)
    await expectVfsErrno(guest.ftruncate(wxFd, 1024n), Errno.EPERM)
    await guestFchmod(guest, wxFd, 0o755)
    expect((await guest.fstat(wxFd)).mode & 0o777).toBe(0o755)
    await expectVfsErrno(guestFchmod(guest, wxFd, 0o655), Errno.EPERM)
    await guest.closeFd(wxFd)

    // F_SEAL_EXEC on non-executable inode does NOT imply write seals and succeeds while mapped.
    const nonExecWxFd = await guestMemfdCreate(guest, "non-exec-wx", MemfdFlag.ALLOW_SEALING)
    await guest.ftruncate(nonExecWxFd, 4096n)
    await guestFchmod(guest, nonExecWxFd, 0o600)
    const map2 = await guestMmapSharedAttach(guest, nonExecWxFd, 0, MMAP_SHARED_PAGE_BYTES, 0n)
    await guestFdAddSeals(guest, nonExecWxFd, FileSeal.EXEC)
    expect(await guestFdGetSeals(guest, nonExecWxFd)).toBe(FileSeal.EXEC)
    await guest.write(nonExecWxFd, enc.encode("still-writable"), 0n)
    await expectVfsErrno(guestFchmod(guest, nonExecWxFd, 0o700), Errno.EPERM)
    await guestMmapSharedDetach(guest, map2)
    await guest.closeFd(nonExecWxFd)
  })

  test("preserves raw memfdName bytes in /proc/<pid>/fd/N across dup, invalid UTF-8, BOM, and lane reuse", async () => {
    const { engine, processTable, guest, contextKey } = await openHarness()
    const pid = contextKey
    const rows = procRows(pid, contextKey)
    const procfsSource = new ProcfsSource(processTable)
    cleanups.push(async () => {
      procfsSource.clear()
    })
    await procfsSource.setDirectory(pid, rows.directory)
    const procfs = new ProcfsDriver(procfsSource, {
      system: kernelProcfsSystem(workerClock, processTable.systemInfo),
    })
    await guest.mkdir("/proc")
    await engine.mount({ at: "/proc", driver: procfs, type: "procfs" })

    const invalidUtf8 = Uint8Array.of(0xff, 0xfe, 0x80, 0x61)
    const leadingBom = Uint8Array.of(0xef, 0xbb, 0xbf, 0x62, 0x6f, 0x6d)
    const rawFd = await guestMemfdCreate(guest, invalidUtf8, MemfdFlag.ALLOW_SEALING)
    const bomFd = await guestMemfdCreate(guest, leadingBom, MemfdFlag.ALLOW_SEALING)
    const emptyFd = await guestMemfdCreate(guest, new Uint8Array(0), 0)

    // Overwrite the lane payload with another write to prove memfdName was copied out of the lane.
    await guest.write(rawFd, enc.encode("overwrite-lane-payload-bytes"), 0n)

    const dupFd = await guest.dup(rawFd)
    const expectTarget = (raw: Uint8Array) =>
      concatBytes(enc.encode("/memfd:"), raw, enc.encode(" (deleted)"))

    expect(await guest.readlink(`/proc/${pid}/fd/${rawFd}`)).toEqual(expectTarget(invalidUtf8))
    expect(await guest.readlink(`/proc/${pid}/fd/${dupFd}`)).toEqual(expectTarget(invalidUtf8))
    expect(await guest.readlink(`/proc/${pid}/fd/${bomFd}`)).toEqual(expectTarget(leadingBom))
    expect(await guest.readlink(`/proc/${pid}/fd/${emptyFd}`)).toEqual(
      expectTarget(new Uint8Array(0)),
    )

    // Reopen read-only via O_EMPTY_PATH (same mechanism as /proc/self/fd/N):
    // preserves raw target in /proc and denies F_ADD_SEALS with EPERM while F_GET_SEALS succeeds.
    const reopenedReply = await guest.invokeAsync(
      VfsOpcode.OPENAT,
      OpenFlagBit.READ | OpenFlagBit.EMPTY_PATH,
      BigInt(rawFd),
      0n,
      0n,
    )
    expect(reopenedReply.errno).toBe(0)
    const reopenedFd = Number(reopenedReply.res)
    expect(await guest.readlink(`/proc/${pid}/fd/${reopenedFd}`)).toEqual(expectTarget(invalidUtf8))
    expect(await guestFdGetSeals(guest, reopenedFd)).toBe(0)
    await expectVfsErrno(guestFdAddSeals(guest, reopenedFd, FileSeal.SHRINK), Errno.EPERM)
    expect(await guest.fcntlFd(reopenedFd, FcntlFdCmd.F_GETFL)).toBe(0n)

    await guest.closeFd(reopenedFd)
    await guest.closeFd(dupFd)
    await guest.closeFd(rawFd)
    await guest.closeFd(bomFd)
    await guest.closeFd(emptyFd)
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
