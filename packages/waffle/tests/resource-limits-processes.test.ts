import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { EBADF, EINVAL, EIO, ENOENT, EPERM } from "../core/control/errno.ts"
import { RIGHT_FD_WRITE, RIGHTS_ALL } from "../core/rights.ts"
import {
  DEFAULT_FILE_LIMIT,
  defaultLimit,
  FILE_LIMIT_MAX,
  RLIM_INFINITY,
  Resource,
  type ResourceLimit,
} from "../core/control/resource-limits.ts"
import { releaseDirectoryStampUnit } from "../proc/directory.ts"
import {
  serveForkCancel,
  serveForkExec,
  serveForkExit,
  serveForkReserve,
} from "../proc/owner/fork.ts"
import { decodeLimitReply, LimitOwnerRequestKind } from "../proc/owner/limits/codec.ts"
import { serveLimitOwnerRequest } from "../proc/owner/limits/store.ts"
import { serveSpawn, type OwnerLaunchPayload } from "../proc/owner/spawn.ts"
import { PipeController } from "../proc/pipes.ts"
import { ProcessErrno } from "../proc/types.ts"
import type { StageFileAction } from "../vfs/kernel/process-table.ts"
import { slotTableByteLength } from "../vfs/kernel/index.ts"
import { MAX_OPEN_FDS_PER_PROCESS } from "../vfs/kernel/slot-table.ts"
import { FileLimitFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.ts"
import { Errno } from "../vfs/errno.ts"
import { ROOT_CALLER } from "../vfs/types.ts"
import { createExactOwnerHarness, exactRootSpawnRequest } from "./fixtures/exact-owner.ts"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.ts"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"
import { createKernelEnv, makeLaneSab } from "./helpers/authority-kernel-env.ts"
import { TestVfs } from "./vfs-test-fs.ts"

setDefaultTimeout(TEST_CAP_MS)
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

const limit = (cur: bigint, max: bigint): ResourceLimit => ({ cur, max })

describe("RLIMIT_NOFILE over the kernel lane", () => {
  test("RLIM_INFINITY is the largest limit, not -1", () => {
    const fs = new TestVfs()
    try {
      fs.exchangeFileLimit(limit(8n, 16n))
      expect(fs.exchangeFileLimit(limit(8n, RLIM_INFINITY))).toBe(EPERM)
      expect(fs.exchangeFileLimit(limit(RLIM_INFINITY, 16n))).toBe(EINVAL)
      expect(fs.exchangeFileLimit(limit(RLIM_INFINITY, RLIM_INFINITY))).toBe(EPERM)
      expect(fs.exchangeFileLimit()).toEqual(limit(8n, 16n))
      fs.client.closeFdSync(fs.client.openSync("/", { access: "read", directory: true }))
    } finally {
      fs.close()
    }
  })

  test("refuses a flag bit it does not know, and changes nothing", () => {
    const fs = new TestVfs()
    try {
      const unknown = FileLimitFlagBit.SET << 1
      for (const flags of [unknown, unknown | FileLimitFlagBit.SET])
        expect(fs.client.invokeSync(VfsOpcode.FILE_LIMIT, flags, 1n, 1n, 0n).errno).toBe(
          Errno.EINVAL,
        )
      expect(fs.exchangeFileLimit()).toEqual(DEFAULT_FILE_LIMIT)
    } finally {
      fs.close()
    }
  })
})

describe("posix_spawn file actions under RLIMIT_NOFILE", () => {
  const SOFT = 8
  const PAST_LIMIT = 20
  const open = (targetFd: number, path: string): StageFileAction => ({
    kind: "open",
    targetFd,
    path,
    options: { access: "read" },
    cloexec: false,
    nonBlock: false,
  })
  const dup2 = (oldFd: number, newFd: number): StageFileAction => ({ kind: "dup2", oldFd, newFd })

  /** A parent with a file on guest fd 4 and a pipe writer on 5, then a soft limit of `SOFT`. */
  async function limitedParent(soft = SOFT) {
    const h = await createExactOwnerHarness()
    cleanup.push(h.dispose)
    const pipe = new PipeController({ capacity: 1024, registry: h.pipeRegistry })
    const write = pipe.retain(h.rootTransport.pid, "write")
    cleanup.push(async () => write.close())
    h.registerPipe(pipe, write)
    const { id, mode, slot, incarnation } = write.handle()
    const root = await h.parentVfs.open("/", { access: "read", directory: true })
    const file = await h.parentVfs.open("/file", { access: "readwrite", create: true })
    // Fill the parent's kernel table past the limit: a child's slot numbers are not its fds.
    for (let fd = file + 1; fd < PAST_LIMIT; fd++)
      await h.parentVfs.open("/file", { access: "read" })
    const request = exactRootSpawnRequest(root)
    request.bindings.push(
      { fd: 4, reference: 1, rightsBase: RIGHTS_ALL, rightsInheriting: 0n },
      { fd: 5, reference: 2, rightsBase: RIGHT_FD_WRITE, rightsInheriting: 0n },
    )
    request.resources.push(
      { kind: "vfs", resource: "file", kernelFd: file },
      { kind: "pipe", pipeId: id, mode, slot, incarnation },
    )
    h.processTable.exchangeFileLimit(100, limit(BigInt(soft), BigInt(FILE_LIMIT_MAX)))
    const spawn = (...stageActions: StageFileAction[]) =>
      h.submitSpawn({ ...request, stageActions })
    return { h, spawn }
  }

  test("a redirect below the limit works whatever kernel slots it uses", async () => {
    // The parent's fds 3 to 5 are past its limit, which neither blocks a redirect nor its child.
    const { h, spawn } = await limitedParent(2)
    for (const source of [4, 5]) expect(await spawn(dup2(source, 1))).toBeGreaterThan(0)
    expect(await spawn(open(0, "/file"), dup2(0, 1))).toBeGreaterThan(0)
    for (const payload of h.payloads)
      expect(payload.transport.bindings.map((binding) => binding.fd)).toContain(1)
  })

  test("a target at or past the limit is EBADF, for a file and for a pipe", async () => {
    const { h, spawn } = await limitedParent()
    for (const source of [4, 5]) {
      expect(await spawn(dup2(source, PAST_LIMIT))).toBe(-EBADF)
      expect(await spawn(dup2(source, SOFT))).toBe(-EBADF)
      expect(await spawn(dup2(source, SOFT - 1))).toBeGreaterThan(0)
    }
    expect(await spawn(open(PAST_LIMIT, "/file"))).toBe(-EBADF)
    expect(await spawn(open(SOFT, "/file"))).toBe(-EBADF)
    expect(await spawn(open(SOFT - 1, "/file"))).toBeGreaterThan(0)
    expect(h.payloads).toHaveLength(3)
  })

  test("actions fail in order: a missing file before a target past the limit", async () => {
    const { spawn } = await limitedParent()
    expect(await spawn(open(PAST_LIMIT, "/missing"))).toBe(-ENOENT)
    expect(await spawn(open(6, "/missing"), dup2(5, PAST_LIMIT))).toBe(-ENOENT)
    expect(await spawn(dup2(5, PAST_LIMIT), open(6, "/missing"))).toBe(-EBADF)
  })
})

describe("limits across fork, spawn and exec", () => {
  test("an explicit exec keeps a limit changed after its record was reserved", async () => {
    const env = await createKernelEnv()
    cleanup.push(() => env.dispose())
    const parent = env.attachGuest({ ...ROOT_CALLER, contextKey: 60 })
    const fd = await parent.client.open("/kept", { access: "readwrite", create: true })
    await env.processTable.reserveExec(60, 62, { fds: [fd] }, 0)
    const changed = limit(40n, 50n)
    env.processTable.exchangeFileLimit(60, changed)
    const channel = new MessageChannel()
    await env.spawns.handle(
      {
        id: 0,
        type: "attachSpawnedLane",
        laneId: 900,
        contextKey: 62,
        sab: makeLaneSab(env.supervisor.ownerEpoch),
        doorbellPort: channel.port1,
        mode: "adopt",
        sourceContextKey: 60,
        parentCaller: { ...ROOT_CALLER, contextKey: 60 },
        slotTable: new SharedArrayBuffer(slotTableByteLength(MAX_OPEN_FDS_PER_PROCESS)),
      },
      0,
    )
    cleanup.push(async () => channel.port2.close())
    await env.processTable.populateExec(62)
    expect(env.processTable.exchangeFileLimit(62)).toEqual(changed)
  })

  test("a spawn that cannot attach its terminal leaves no limits behind", async () => {
    const env = makeS2a2OwnerEnv()
    const { limits, ttys } = env.image.root
    const none = limit(0n, 0n)
    limits.exchange(env.root.pid, Resource.CORE, none)
    const master = ttys.openHostMaster(80, 24)
    spyOn(ttys, "attachSessionControllingTty").mockReturnValue(false)
    const spawned = spyOn(ttys, "onSpawnProcess")
    const request = {
      ...spawnRequest(),
      job: -1,
      jobLifetime: "caller-fatal",
      setsid: true,
      hostTerminalMaster: master.endpointId,
    }
    const image = { ...env.image, hostCommand: true }
    expect(await serveSpawn(image, request, hostFor([]), { id: 1 })).toBe(-EIO)
    const child = spawned.mock.calls[0]![1]
    expect(limits.get(child, Resource.CORE)).toEqual(defaultLimit(Resource.CORE))
    expect(limits.get(env.root.pid, Resource.CORE)).toEqual(none)
  })
})

function spawnRequest(executable = "child") {
  return {
    executable,
    argv: [executable],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
    bindings: [],
    resources: [],
    launchData: false,
  }
}

function hostFor(launched: OwnerLaunchPayload[]) {
  const rethrow = (error: unknown) => {
    throw error
  }
  return {
    launch: (payload: OwnerLaunchPayload) => launched.push(payload),
    report: rethrow,
    fault: rethrow,
  }
}

describe("limits a child sets between fork and exec", () => {
  const signals = { signalMask: 0n, signalIgnore: 0n, signalPending: 0n }

  function forkEnv() {
    const env = makeS2a2OwnerEnv()
    const launched: OwnerLaunchPayload[] = []
    const { limits } = env.image.root
    const prlimit = (resource: Resource, next?: ResourceLimit) => {
      const reply = serveLimitOwnerRequest(env.image, {
        kind: LimitOwnerRequestKind.PRLIMIT,
        resource,
        ...(next ? { next } : {}),
      })
      return decodeLimitReply(reply.replyPayload)
    }
    return { env, launched, host: hostFor(launched), limits, parent: env.root.pid, prlimit }
  }

  test("exec publishes them with the child and leaves the parent's alone", async () => {
    const { env, launched, host, limits, parent, prlimit } = forkEnv()
    prlimit(Resource.CORE, limit(5n, 10n))
    prlimit(Resource.AS, limit(7n, 7n))
    const child = await serveForkReserve(env.image, host)
    expect(prlimit(Resource.CORE)).toEqual(limit(5n, 10n))
    expect(prlimit(Resource.CORE, limit(0n, 0n))).toEqual(limit(5n, 10n))
    expect(prlimit(Resource.CORE)).toEqual(limit(0n, 0n))
    expect(prlimit(Resource.AS)).toEqual(limit(7n, 7n))
    expect(() => prlimit(Resource.CORE, limit(0n, 1n))).toThrow(
      expect.objectContaining({ errno: ProcessErrno.PERM }),
    )
    expect(limits.get(parent, Resource.CORE)).toEqual(limit(5n, 10n))
    expect(await serveForkExec(env.image, child, signals, spawnRequest(), host, { id: 2 })).toBe(
      child,
    )
    releaseDirectoryStampUnit(launched[0]!.stamp)
    expect(limits.get(child, Resource.CORE)).toEqual(limit(0n, 0n))
    expect(limits.get(child, Resource.AS)).toEqual(limit(7n, 7n))
    expect(prlimit(Resource.CORE)).toEqual(limit(5n, 10n))
  })

  for (const end of ["exit", "cancel"] as const)
    test(`${end} drops them, and the next child starts from its parent`, async () => {
      const { env, launched, host, limits, parent, prlimit } = forkEnv()
      const child = await serveForkReserve(env.image, host)
      prlimit(Resource.NPROC, limit(1n, 1n))
      if (end === "cancel") expect(await serveForkCancel(env.image, child, host)).toBe(0)
      else {
        expect(await serveForkExit(env.image, child, "exited", 0, host, { id: 2 })).toBe(child)
        releaseDirectoryStampUnit(launched[0]!.stamp)
      }
      const initial = defaultLimit(Resource.NPROC)
      expect(limits.get(parent, Resource.NPROC)).toEqual(initial)
      expect(limits.get(child, Resource.NPROC)).toEqual(initial)
      expect(await serveForkReserve(env.image, host)).toBeGreaterThan(0)
      expect(prlimit(Resource.NPROC)).toEqual(initial)
    })
})
