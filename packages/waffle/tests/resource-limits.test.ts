import { describe, expect, test } from "bun:test"
import {
  DEFAULT_FILE_LIMIT,
  DEFAULT_TASK_LIMIT,
  defaultLimit,
  FILE_LIMIT_MAX,
  LimitRefusal,
  limitChangeRefusal,
  PROCESS_TASK_MAX,
  RLIM_INFINITY,
  Resource,
  type ResourceLimit,
} from "../core/control/resource-limits.ts"
import { EFAULT } from "../core/control/errno.ts"
import { MAX_PROCESS_THREADS } from "../core/control/thread-limits.ts"
import { RIGHT_FD_READ } from "../core/rights.ts"
import { SlotKind } from "../core/slot-kind.ts"
import { runPrlimit, type PrlimitHost } from "../proc/abi/prlimit.ts"
import {
  decodeLimitOwnerRequestFrame,
  decodeLimitReply,
  encodeLimitReply,
  encodeOwnerPrlimit,
} from "../proc/owner/limits/codec.ts"
import { OwnerLimits } from "../proc/owner/limits/store.ts"
import { ProcessErrno, ProcessError } from "../proc/types.ts"
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.ts"
import { ProcessFdTable } from "../vfs/kernel/ofd.ts"

const limit = (cur: bigint, max: bigint): ResourceLimit => ({ cur, max })
const RECORD_BYTES = 16
const PID = 7

function expectErrno(run: () => unknown, errno: ErrnoCode): void {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(VfsErrnoError)
    expect((error as VfsErrnoError).errno).toBe(errno)
    return
  }
  throw new Error(`expected errno ${errno}`)
}

function expectProcessErrno(run: () => unknown, errno: number): void {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ProcessError)
    expect((error as ProcessError).errno).toBe(errno)
    return
  }
  throw new Error(`expected process errno ${errno}`)
}

function pipeEnd(table: ProcessFdTable): number {
  return table.installEndpoint({
    kind: SlotKind.PIPE,
    endpointId: 0,
    secondary: false,
    cloexec: false,
    grant: { base: RIGHT_FD_READ, inheriting: 0n },
  })
}

describe("the limit change rule", () => {
  test("follows Linux's do_prlimit for an unprivileged process", () => {
    const current = limit(10n, 20n)
    expect(limitChangeRefusal(Resource.CORE, current, limit(5n, 20n))).toBe(LimitRefusal.NONE)
    expect(limitChangeRefusal(Resource.CORE, current, limit(20n, 15n))).toBe(LimitRefusal.INVALID)
    expect(limitChangeRefusal(Resource.CORE, current, limit(5n, 21n))).toBe(
      LimitRefusal.NOT_PERMITTED,
    )
    expect(
      limitChangeRefusal(Resource.NOFILE, DEFAULT_FILE_LIMIT, limit(1n, FILE_LIMIT_MAX + 1n)),
    ).toBe(LimitRefusal.NOT_PERMITTED)
  })

  test("reports the descriptor table, the thread cap and no limit as defaults", () => {
    expect(defaultLimit(Resource.NOFILE)).toEqual(limit(FILE_LIMIT_MAX, FILE_LIMIT_MAX))
    expect(defaultLimit(Resource.NPROC)).toEqual(DEFAULT_TASK_LIMIT)
    expect(PROCESS_TASK_MAX).toBe(MAX_PROCESS_THREADS + 1)
    expect(defaultLimit(Resource.STACK)).toEqual(limit(RLIM_INFINITY, RLIM_INFINITY))
    expect(defaultLimit(Resource.CPU)).toEqual(limit(RLIM_INFINITY, RLIM_INFINITY))
  })
})

describe("the process owner's limit store", () => {
  test("stores a lowered limit, refuses a raised hard limit and leaves NOFILE alone", () => {
    const limits = new OwnerLimits()
    expect(limits.exchange(PID, Resource.CORE)).toEqual(limit(RLIM_INFINITY, RLIM_INFINITY))
    expect(limits.exchange(PID, Resource.CORE, limit(0n, 100n))).toEqual(
      limit(RLIM_INFINITY, RLIM_INFINITY),
    )
    expect(limits.get(PID, Resource.CORE)).toEqual(limit(0n, 100n))
    expect(limits.exchange(PID, Resource.CORE, limit(100n, 100n))).toEqual(limit(0n, 100n))
    expectProcessErrno(
      () => limits.exchange(PID, Resource.CORE, limit(0n, 101n)),
      ProcessErrno.PERM,
    )
    expectProcessErrno(() => limits.exchange(PID, Resource.CORE, limit(2n, 1n)), ProcessErrno.INVAL)
    expectProcessErrno(() => limits.exchange(PID, Resource.NOFILE), ProcessErrno.INVAL)
    expectProcessErrno(() => limits.exchange(PID, 16), ProcessErrno.INVAL)
    expect(limits.get(PID, Resource.CORE)).toEqual(limit(100n, 100n))
  })

  test("a child starts with its parent's limits and drops them when it dies", () => {
    const limits = new OwnerLimits()
    limits.exchange(PID, Resource.NPROC, limit(4n, 8n))
    limits.adopt(PID + 1, limits.snapshot(PID))
    expect(limits.get(PID + 1, Resource.NPROC)).toEqual(limit(4n, 8n))
    limits.exchange(PID + 1, Resource.NPROC, limit(2n, 2n))
    expect(limits.get(PID, Resource.NPROC)).toEqual(limit(4n, 8n))
    limits.adopt(PID + 1, limits.snapshot(PID + 5))
    expect(limits.get(PID + 1, Resource.NPROC)).toEqual(DEFAULT_TASK_LIMIT)
    limits.exchange(PID + 2, Resource.CORE, limit(0n, 0n))
    limits.reconcileDeadProcesses(new Set([PID]))
    expect(limits.get(PID + 2, Resource.CORE)).toEqual(limit(RLIM_INFINITY, RLIM_INFINITY))
    expect(limits.get(PID, Resource.NPROC)).toEqual(limit(4n, 8n))
  })

  test("RLIMIT_NPROC counts the main thread against the secondaries a process may run", () => {
    const limits = new OwnerLimits()
    expect(limits.threadLimit(PID)).toBe(MAX_PROCESS_THREADS)
    limits.exchange(PID, Resource.NPROC, limit(3n, DEFAULT_TASK_LIMIT.max))
    expect(limits.threadLimit(PID)).toBe(2)
    limits.exchange(PID, Resource.NPROC, limit(0n, 0n))
    expect(limits.threadLimit(PID)).toBe(0)
  })

  test("keeps RLIMIT_SIGPENDING per process, readable by the owner that will queue signals", () => {
    const limits = new OwnerLimits()
    limits.exchange(PID, Resource.SIGPENDING, limit(2n, 8n))
    limits.adopt(PID + 1, limits.snapshot(PID))
    limits.exchange(PID + 1, Resource.SIGPENDING, limit(1n, 8n))
    expect(limits.get(PID, Resource.SIGPENDING)).toEqual(limit(2n, 8n))
    expect(limits.get(PID + 1, Resource.SIGPENDING)).toEqual(limit(1n, 8n))
    expect(limits.get(PID + 2, Resource.SIGPENDING)).toEqual(limit(RLIM_INFINITY, RLIM_INFINITY))
  })
})

describe("the limit frames", () => {
  test("round-trip a read, a change and a reply, with RLIM_INFINITY intact", () => {
    const read = encodeOwnerPrlimit(Resource.CORE)
    expect(decodeLimitOwnerRequestFrame(read, read.length)).toEqual({
      kind: read[1],
      resource: Resource.CORE,
    } as never)
    const change = encodeOwnerPrlimit(Resource.NPROC, limit(3n, RLIM_INFINITY))
    expect(decodeLimitOwnerRequestFrame(change, change.length).next).toEqual(
      limit(3n, RLIM_INFINITY),
    )
    expect(decodeLimitReply(encodeLimitReply(limit(RLIM_INFINITY, 9n)))).toEqual(
      limit(RLIM_INFINITY, 9n),
    )
    const truncated = change.subarray(0, change.length - 1)
    expectProcessErrno(
      () => decodeLimitOwnerRequestFrame(truncated, truncated.length),
      ProcessErrno.INVAL,
    )
  })
})

describe("RLIMIT_NOFILE in the descriptor table", () => {
  test("new descriptors stay below the soft limit; descriptors above it stay open", async () => {
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 })
    const first = pipeEnd(fds)
    const second = pipeEnd(fds)
    const third = pipeEnd(fds)
    expect([first, second, third]).toEqual([0, 1, 2])
    expect(fds.fileLimit.exchange(limit(2n, 4n))).toEqual(DEFAULT_FILE_LIMIT)
    expectErrno(() => pipeEnd(fds), Errno.EMFILE)
    expectErrno(() => fds.dup(first), Errno.EMFILE)
    expect(fds.get(third)).toBeDefined()
    fds.close(first)
    expect(pipeEnd(fds)).toBe(0)
    expectErrno(() => fds.dup2(first, 3), Errno.EMFILE)
    expectErrno(() => fds.requireBelowLimit(3), Errno.EBADF)
    expectErrno(() => fds.dup(first, { minFd: 2 }), Errno.EINVAL)
    expect(fds.fileLimit.exchange(limit(4n, 4n))).toEqual(limit(2n, 4n))
    expect(fds.dup2(first, 3)).toBe(3)
    expectErrno(() => fds.dup(first, { minFd: 1 }), Errno.EMFILE)
    fds.close(second)
    expect(fds.dup(first, { minFd: 1 })).toBe(1)
    await fds.closeAll()
  })

  test("with a soft limit of 0, F_DUPFD from 0 is EINVAL and dup is EMFILE", async () => {
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 })
    const open = pipeEnd(fds)
    fds.fileLimit.exchange(limit(0n, 4n))
    expectErrno(() => fds.dup(open, { minFd: 0 }), Errno.EINVAL)
    expectErrno(() => fds.dup(open), Errno.EMFILE)
    await fds.closeAll()
  })

  test("refuses a raised hard limit, a soft limit above it and one above the table", () => {
    const fds = new ProcessFdTable(undefined, { lockOwnerPid: 1 })
    expectErrno(() => fds.fileLimit.exchange(limit(1n, FILE_LIMIT_MAX + 1n)), Errno.EPERM)
    expectErrno(() => fds.fileLimit.exchange(limit(9n, 8n)), Errno.EINVAL)
    fds.fileLimit.exchange(limit(8n, 8n))
    expectErrno(() => fds.fileLimit.exchange(limit(9n, 9n)), Errno.EPERM)
    expect(fds.fileLimit.limit).toEqual(limit(8n, 8n))
  })
})

describe("runtime_proc.prlimit", () => {
  const OTHER_LIVE_PID = PID + 1

  function host() {
    const memory = new ArrayBuffer(64)
    const owner = new OwnerLimits()
    let fileLimit = DEFAULT_FILE_LIMIT
    const calls: number[] = []
    const prlimitHost: PrlimitHost = {
      guestPid: () => PID,
      pid: PID,
      service: {
        prlimit: (pid, resource, next) => {
          calls.push(resource)
          return owner.exchange(pid, resource, next)
        },
        getsid: (_caller, pid) => {
          if (pid !== OTHER_LIVE_PID) throw new ProcessError(ProcessErrno.SRCH, "unknown process")
          return PID
        },
      },
      fs: {
        exchangeFileLimit: (next) => {
          const previous = fileLimit
          if (next) fileLimit = next
          return previous
        },
      },
      view: (ptr, length) => {
        if (ptr + length > memory.byteLength) throw new ProcessError(EFAULT, "fault")
        return new DataView(memory, ptr, length)
      },
    }
    const write = (ptr: number, value: ResourceLimit) => {
      const view = new DataView(memory, ptr, RECORD_BYTES)
      view.setBigUint64(0, value.cur, true)
      view.setBigUint64(8, value.max, true)
    }
    const read = (ptr: number): ResourceLimit => {
      const view = new DataView(memory, ptr, RECORD_BYTES)
      return limit(view.getBigUint64(0, true), view.getBigUint64(8, true))
    }
    return { prlimitHost, write, read, calls, fileLimit: () => fileLimit }
  }

  const NEW = 16
  const OLD = 32

  test("routes NOFILE to the filesystem and the rest to the owner", () => {
    const h = host()
    h.write(NEW, limit(64n, 128n))
    expect(runPrlimit(h.prlimitHost, 0, Resource.NOFILE, NEW, OLD)).toBe(0)
    expect(h.read(OLD)).toEqual(DEFAULT_FILE_LIMIT)
    expect(h.fileLimit()).toEqual(limit(64n, 128n))
    expect(h.calls).toEqual([])
    h.write(NEW, limit(0n, 0n))
    expect(runPrlimit(h.prlimitHost, PID, Resource.CORE, NEW, OLD)).toBe(0)
    expect(h.read(OLD)).toEqual(limit(RLIM_INFINITY, RLIM_INFINITY))
    expect(runPrlimit(h.prlimitHost, 0, Resource.CORE, 0, OLD)).toBe(0)
    expect(h.read(OLD)).toEqual(limit(0n, 0n))
    expect(h.calls).toEqual([Resource.CORE, Resource.CORE])
  })

  test("refuses another process, an unknown resource and a bad span before any change", () => {
    const h = host()
    h.write(NEW, limit(1n, 1n))
    const on = (pid: number, resource: number) => () =>
      runPrlimit(h.prlimitHost, pid, resource, NEW, OLD)
    expect(on(OTHER_LIVE_PID, Resource.CORE)()).toBe(-ProcessErrno.PERM)
    // Linux looks the process up before it checks the resource.
    expect(on(-1, 16)()).toBe(-ProcessErrno.SRCH)
    expectProcessErrno(on(OTHER_LIVE_PID + 1, 16), ProcessErrno.SRCH)
    expect(runPrlimit(h.prlimitHost, 0, 16, NEW, OLD)).toBe(-ProcessErrno.INVAL)
    expect(() => runPrlimit(h.prlimitHost, 0, Resource.CORE, NEW, 60)).toThrow(ProcessError)
    expect(h.calls).toEqual([])
  })
})
