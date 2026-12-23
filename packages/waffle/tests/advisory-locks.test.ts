import * as fc from "@shaulavo/standards/dist/fast-check.js"
import { describe, expect, test } from "bun:test"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { VfsLockManager, type LockHolder, type LockIdentity } from "../vfs/locks.js"
import type { LockRequest } from "../kernel/page/types/rooted.js"

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- VfsLockManager helpers ----

function inode(ino: number): LockIdentity {
  return { fsId: "lock-test", ino: BigInt(ino) }
}

function holder(pid: number, ofd = pid, fdId = ofd): LockHolder {
  return { pid, ofdId: BigInt(ofd), fdId: BigInt(fdId) }
}

/** Run one lock request and return its POSIX errno (0 on success). */
async function attempt(
  locks: VfsLockManager,
  target: LockIdentity,
  owner: LockHolder,
  request: LockRequest,
): Promise<number> {
  try {
    await locks.lock(target, owner, request)
    return 0
  } catch (error) {
    if (error instanceof VfsErrnoError) return error.errno
    throw error
  }
}

function flock(
  locks: VfsLockManager,
  ino: number,
  owner: LockHolder,
  type: LockRequest["type"],
  wait = false,
  signal?: AbortSignal,
): Promise<number> {
  return attempt(locks, inode(ino), owner, {
    style: "flock",
    type,
    wait,
    ...(signal ? { signal } : {}),
  })
}

function range(
  locks: VfsLockManager,
  ino: number,
  owner: LockHolder,
  type: LockRequest["type"],
  start: number,
  length: number,
  options: { readonly style?: "posix" | "ofd"; readonly wait?: boolean; signal?: AbortSignal } = {},
): Promise<number> {
  return attempt(locks, inode(ino), owner, {
    style: options.style ?? "posix",
    type,
    start: BigInt(start),
    length: BigInt(length),
    wait: options.wait ?? false,
    ...(options.signal ? { signal: options.signal } : {}),
  })
}

function conflict(
  locks: VfsLockManager,
  ino: number,
  owner: LockHolder,
  type: "shared" | "exclusive",
  start: number,
  length: number,
  style: "posix" | "ofd" = "posix",
) {
  return locks.getRecordLock(inode(ino), owner, {
    style,
    type,
    start: BigInt(start),
    length: BigInt(length),
  })
}

const lockChange = fc.record({
  type: fc.constantFrom("shared", "exclusive", "unlock"),
  start: fc.integer({ min: 0, max: 15 }),
  length: fc.integer({ min: 0, max: 16 }),
})

async function checkRangeChanges(
  changes: readonly { type: LockRequest["type"]; start: number; length: number }[],
) {
  const locks = new VfsLockManager()
  const owner = holder(101)
  const observer = holder(202)
  // Byte 31 lies beyond every finite range. Only a zero length extends through it.
  const bytes = Array<LockRequest["type"]>(32).fill("unlock")
  for (const { type, start, length } of changes) {
    expect(await range(locks, 7, owner, type, start, length)).toBe(0)
    bytes.fill(type, start, length === 0 ? bytes.length : start + length)
    for (const [offset, mode] of bytes.entries()) {
      const found = conflict(locks, 7, observer, "exclusive", offset, 1)
      expect(found?.type ?? "unlock").toBe(mode)
    }
  }
}

/** A pending lock wait plus a race-free check that it is still parked. */
function parked(promise: Promise<number>) {
  let done = false
  void promise.then(() => {
    done = true
  })
  return {
    promise,
    async pending(): Promise<boolean> {
      await settle(5)
      return !done
    },
  }
}

describe("VfsLockManager semantics", () => {
  test("flock shared/exclusive compatibility, Linux conversion drop, downgrade, and unlock", async () => {
    const locks = new VfsLockManager()
    const [a, b, c] = [holder(1), holder(2), holder(3)]
    expect(await flock(locks, 1, a, "shared")).toBe(0)
    expect(await flock(locks, 1, b, "shared")).toBe(0)
    // Non-conversion failed acquisition leaves existing locks untouched.
    expect(await flock(locks, 1, c, "exclusive")).toBe(Errno.EAGAIN)
    // Same-mode re-lock keeps the existing shared lock.
    expect(await flock(locks, 1, a, "shared")).toBe(0)
    // Linux flock(2) conversion: failed nonblocking SH -> EX drops the caller's prior LOCK_SH.
    expect(await flock(locks, 1, a, "exclusive")).toBe(Errno.EAGAIN)
    expect(await flock(locks, 1, c, "exclusive")).toBe(Errno.EAGAIN)
    expect(await flock(locks, 1, b, "unlock")).toBe(0)
    // Because `a` dropped LOCK_SH on the failed conversion, `c` now acquires LOCK_EX immediately.
    expect(await flock(locks, 1, c, "exclusive")).toBe(0)
    expect(await flock(locks, 1, c, "unlock")).toBe(0)
    expect(await flock(locks, 1, a, "exclusive")).toBe(0)
    expect(await flock(locks, 1, b, "shared")).toBe(Errno.EAGAIN)
    // Downgrade EX -> SH admits other shared holders.
    expect(await flock(locks, 1, a, "shared")).toBe(0)
    expect(await flock(locks, 1, b, "shared")).toBe(0)
  })

  test("blocking flock upgrade drops prior shared lock before sleeping so two upgraders do not deadlock", async () => {
    const locks = new VfsLockManager()
    const [a, b] = [holder(1), holder(2)]
    expect(await flock(locks, 1, a, "shared")).toBe(0)
    expect(await flock(locks, 1, b, "shared")).toBe(0)
    const abort = new AbortController()
    const waitA = parked(flock(locks, 1, a, "exclusive", true, abort.signal))
    expect(await waitA.pending()).toBe(true)
    // `a` gave up LOCK_SH before sleeping, so `b` upgrades immediately instead of deadlocking.
    expect(await flock(locks, 1, b, "exclusive", true)).toBe(0)
    expect(await waitA.pending()).toBe(true)
    abort.abort()
    expect(await waitA.promise).toBe(Errno.EINTR)
  })

  test("interrupted waits fail EINTR, now and later, while held and free locks still work", async () => {
    const locks = new VfsLockManager()
    const [a, b, c] = [holder(1), holder(2), holder(3)]
    expect(await flock(locks, 1, a, "exclusive")).toBe(0)
    const blocked = parked(flock(locks, 1, b, "exclusive", true))
    expect(await blocked.pending()).toBe(true)
    locks.interruptWaits()
    expect(await blocked.promise).toBe(Errno.EINTR)
    // A wait that would block fails at once; one that need not wait, or need not block, proceeds.
    expect(await flock(locks, 1, c, "exclusive", true)).toBe(Errno.EINTR)
    expect(await flock(locks, 1, c, "exclusive")).toBe(Errno.EAGAIN)
    expect(await flock(locks, 2, c, "exclusive", true)).toBe(0)
    expect(await flock(locks, 1, a, "unlock")).toBe(0)
    expect(await flock(locks, 1, b, "exclusive", true)).toBe(0)
  })

  test("POSIX range splitting, coalescing, upgrading, downgrading, and F_GETLK", async () => {
    const locks = new VfsLockManager()
    const [p1, p2] = [holder(101, 1), holder(202, 2)]
    expect(await range(locks, 7, p1, "exclusive", 0, 100)).toBe(0)
    expect(await range(locks, 7, p1, "unlock", 30, 30)).toBe(0)
    expect(await range(locks, 7, p2, "exclusive", 30, 30)).toBe(0)
    expect(conflict(locks, 7, p2, "shared", 10, 10)).toEqual({
      type: "exclusive",
      pid: 101,
      start: 0n,
      length: 30n,
    })
    expect(conflict(locks, 7, p2, "shared", 70, 0)).toEqual({
      type: "exclusive",
      pid: 101,
      start: 60n,
      length: 40n,
    })
    expect(await range(locks, 7, p1, "shared", 0, 30)).toBe(0)
    expect(await range(locks, 7, p2, "shared", 0, 20)).toBe(0)
    // Adjacent same-mode ranges coalesce into one [0,30) segment.
    expect(await range(locks, 7, p2, "shared", 20, 10)).toBe(0)
    expect(conflict(locks, 7, p1, "exclusive", 5, 1)).toEqual({
      type: "shared",
      pid: 202,
      start: 0n,
      length: 30n,
    })
    // Invalid ranges are rejected before touching the table.
    expect(await range(locks, 7, p1, "exclusive", -5, 10)).toBe(Errno.EINVAL)
  })

  test("POSIX range replacements agree with a byte map after each change", async () => {
    const changes = fc.array(lockChange, { minLength: 1, maxLength: 32, size: "max" })
    await fc.assert(fc.asyncProperty(changes, checkRangeChanges), { seed: 101, numRuns: 64 })
  })

  test("chained downgrades wake readers but leave a conflicting writer interruptible", async () => {
    const locks = new VfsLockManager()
    const [reader, first, second, last] = [holder(1), holder(2), holder(3), holder(4)]
    expect(await range(locks, 1, first, "exclusive", 0, 1)).toBe(0)
    expect(await range(locks, 1, second, "exclusive", 1, 1)).toBe(0)
    expect(await range(locks, 1, last, "exclusive", 2, 1)).toBe(0)
    const abort = new AbortController()
    const writer = range(locks, 1, holder(5), "exclusive", 0, 1, {
      wait: true,
      signal: abort.signal,
    })
    const read = range(locks, 1, reader, "shared", 0, 1, { wait: true })
    const left = range(locks, 1, first, "shared", 0, 2, { wait: true })
    const right = range(locks, 1, second, "shared", 1, 2, { wait: true })

    expect(await range(locks, 1, last, "unlock", 2, 1)).toBe(0)
    expect(conflict(locks, 1, first, "exclusive", 0, 1)?.pid).toBe(reader.pid)
    abort.abort()
    expect(await Promise.all([read, left, right, writer])).toEqual([0, 0, 0, Errno.EINTR])
  })

  test("POSIX F_SETLKW detects 2-way and 3-way deadlocks with EDEADLK", async () => {
    const locks = new VfsLockManager()
    const [p11, p22, p33] = [holder(11), holder(22), holder(33)]
    expect(await range(locks, 9, p11, "exclusive", 0, 10)).toBe(0)
    expect(await range(locks, 9, p22, "exclusive", 10, 10)).toBe(0)
    expect(await range(locks, 9, p33, "exclusive", 20, 10)).toBe(0)
    const wait11 = parked(range(locks, 9, p11, "exclusive", 10, 10, { wait: true }))
    expect(await wait11.pending()).toBe(true)
    // 2-way: 22 waiting on 11 would close 22 -> 11 -> 22.
    expect(await range(locks, 9, p22, "exclusive", 0, 10, { wait: true })).toBe(Errno.EDEADLK)
    const wait22 = parked(range(locks, 9, p22, "exclusive", 20, 10, { wait: true }))
    expect(await wait22.pending()).toBe(true)
    // 3-way: 33 waiting on 11 would close 33 -> 11 -> 22 -> 33.
    expect(await range(locks, 9, p33, "exclusive", 0, 10, { wait: true })).toBe(Errno.EDEADLK)
    // OFD locks have no process owner, so the detector does not apply to them.
    locks.releaseAllForProcess(33)
    expect(await wait22.promise).toBe(0)
    locks.releaseAllForProcess(22)
    expect(await wait11.promise).toBe(0)
  })

  test("aborted blocking waits leave no phantom range or flock lock behind", async () => {
    const locks = new VfsLockManager()
    const [owner, peer, third] = [holder(1), holder(2), holder(3)]
    // Upgrade + extension: owner holds F_RDLCK [0,10) and waits for F_WRLCK [0,20) behind a peer.
    expect(await range(locks, 3, owner, "shared", 0, 10)).toBe(0)
    expect(await range(locks, 3, peer, "shared", 15, 1)).toBe(0)
    const abort = new AbortController()
    const upgrade = parked(
      range(locks, 3, owner, "exclusive", 0, 20, { wait: true, signal: abort.signal }),
    )
    expect(await upgrade.pending()).toBe(true)
    abort.abort()
    expect(await upgrade.promise).toBe(Errno.EINTR)
    // [0,10) is still exactly F_RDLCK and nothing beyond it was granted.
    expect(conflict(locks, 3, third, "exclusive", 0, 0)).toEqual({
      type: "shared",
      pid: 1,
      start: 0n,
      length: 10n,
    })
    expect(await range(locks, 3, third, "shared", 0, 10)).toBe(0)
    expect(await range(locks, 3, third, "exclusive", 10, 5)).toBe(0)

    // Flock conversion aborted while sleeping keeps Linux semantics: the prior lock is gone.
    expect(await flock(locks, 4, owner, "shared")).toBe(0)
    expect(await flock(locks, 4, peer, "shared")).toBe(0)
    const flockAbort = new AbortController()
    const convert = parked(flock(locks, 4, owner, "exclusive", true, flockAbort.signal))
    expect(await convert.pending()).toBe(true)
    flockAbort.abort()
    expect(await convert.promise).toBe(Errno.EINTR)
    expect(await flock(locks, 4, peer, "exclusive")).toBe(0)
    expect(await flock(locks, 4, peer, "unlock")).toBe(0)
    expect(await flock(locks, 4, third, "exclusive")).toBe(0)
  })

  test("partial middle F_UNLCK split enforces maxRangeLocks while whole-range unlock succeeds", async () => {
    const capped = new VfsLockManager({ maxRangeLocks: 1 })
    const [p1, p2] = [holder(1), holder(2)]
    expect(await range(capped, 1, p1, "exclusive", 0, 100)).toBe(0)
    // Splitting [0,100) into [0,20) and [40,100) would need 2 segments > maxRangeLocks(1).
    expect(await range(capped, 1, p1, "unlock", 20, 20)).toBe(Errno.ENOLCK)
    expect(conflict(capped, 1, p2, "shared", 25, 1)).toMatchObject({ start: 0n, length: 100n })
    // A prefix unlock keeps one segment and succeeds.
    expect(await range(capped, 1, p1, "unlock", 0, 20)).toBe(0)
    expect(conflict(capped, 1, p2, "shared", 0, 0)).toMatchObject({ start: 20n, length: 80n })
    // The table is full: an unrelated inode cannot take a new segment.
    expect(await range(capped, 2, p2, "exclusive", 0, 5)).toBe(Errno.ENOLCK)
    // Whole-range unlock drops to zero segments and frees the slot.
    expect(await range(capped, 1, p1, "unlock", 0, 0)).toBe(0)
    expect(conflict(capped, 1, p2, "exclusive", 0, 0)).toBeUndefined()
    expect(await range(capped, 2, p2, "exclusive", 0, 5)).toBe(0)
  })

  test("OFD churn leaves bounded metadata and byte-range/flock/waiter caps return ENOLCK while unlock succeeds", async () => {
    // With caps of 2, any leaked flock, OFD range or waiter record would exhaust the table.
    const churn = new VfsLockManager({ maxFlocks: 2, maxRangeLocks: 2, maxWaiters: 1 })
    const anchor = holder(1, 1)
    expect(await range(churn, 10, anchor, "shared", 0, 10, { style: "ofd" })).toBe(0)
    for (let i = 2; i <= 400; i++) {
      const ofd = holder(i, i)
      expect(await flock(churn, 10, ofd, "shared")).toBe(0)
      expect(await range(churn, 10, ofd, "shared", 0, 10, { style: "ofd" })).toBe(0)
      churn.releaseAllForOfd(inode(10), BigInt(i))
    }
    // Every slot is still free: two flocks, one more OFD range and one waiter all fit.
    expect(await flock(churn, 10, holder(500), "shared")).toBe(0)
    expect(await flock(churn, 10, holder(501), "shared")).toBe(0)
    expect(await range(churn, 10, holder(502), "shared", 20, 5, { style: "ofd" })).toBe(0)
    const blocked = parked(flock(churn, 10, holder(503), "exclusive", true))
    expect(await blocked.pending()).toBe(true)
    churn.releaseAllForOfd(inode(10), 500n)
    churn.releaseAllForOfd(inode(10), 501n)
    expect(await blocked.promise).toBe(0)

    const bounded = new VfsLockManager({ maxRangeLocks: 4, maxFlocks: 2, maxWaiters: 1 })
    const p1 = holder(1)
    for (let i = 0; i < 4; i++) {
      expect(await range(bounded, 1, p1, "exclusive", i * 10, 5)).toBe(0)
    }
    expect(await range(bounded, 1, p1, "exclusive", 100, 5)).toBe(Errno.ENOLCK)
    // Unlocking at the limit MUST succeed and free capacity.
    expect(await range(bounded, 1, p1, "unlock", 0, 5)).toBe(0)
    expect(await range(bounded, 1, p1, "exclusive", 100, 5)).toBe(0)

    // Flock limit + waiter limit return ENOLCK while LOCK_UN always succeeds.
    expect(await flock(bounded, 2, holder(1), "shared")).toBe(0)
    expect(await flock(bounded, 2, holder(2), "shared")).toBe(0)
    expect(await flock(bounded, 2, holder(3), "shared")).toBe(Errno.ENOLCK)
    const abort = new AbortController()
    const waiter = parked(flock(bounded, 2, holder(3), "exclusive", true, abort.signal))
    expect(await waiter.pending()).toBe(true)
    expect(await flock(bounded, 2, holder(4), "exclusive", true)).toBe(Errno.ENOLCK)
    expect(await flock(bounded, 2, holder(1), "unlock")).toBe(0)
    expect(await flock(bounded, 2, holder(3), "shared")).toBe(0)
    abort.abort()
    expect(await waiter.promise).toBe(Errno.EINTR)
  })
})
