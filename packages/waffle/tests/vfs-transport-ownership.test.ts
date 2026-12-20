import { MutationKind } from "../vfs/types.js"
import { writeRequestHeader } from "../vfs/transport/guest-request.js"
import { RIGHT_FD_WRITE } from "../core/rights.js"
import {
  drain,
  mounted as publicationVolume,
  observe as observePublication,
} from "./fixtures/diskfs-publication.js"
import { PROCFS_OPTIONS } from "./fixtures/ephemeral-mounts.js"
import {
  activeScratchBytes,
  closeProcess,
  laneCancelHookCount,
  openFdCount,
  setProcessCaller,
} from "./fixtures/dispatcher-probes.js"
import { describe, expect, test } from "bun:test"
import {
  DevfsDriver,
  Errno,
  ProcfsDriver,
  ROOT_CALLER,
  TmpfsDriver,
  VfsEngine,
  VfsErrnoError,
  type ErrnoCode,
} from "../vfs/index.js"
import type { CatalogRow } from "../vfs/diskfs/workspace-catalog.js"
import {
  RuntimeViewClient,
  RuntimeViewHost,
  removeWorkspace,
  type WorkspaceRemovalOps,
} from "../vfs/ownership/index.js"
import { beginLaneAttach } from "../vfs/runtime-bridge.js"
import { MAX_RUNTIME_THREADS } from "../core/control/thread-limits.js"
import {
  DoorbellState,
  LANE_PAYLOAD_BYTES,
  LANE_TOTAL_BYTES,
  LaneState,
  LaneSupervisor,
  MAX_ADMITTED_LANES,
  NAMESPACE_EPOCH_DISABLED,
  NAMESPACE_EPOCH_WRAP_LIMIT,
  VfsGuestClient,
  VfsKernelDispatcher,
  VfsOpcode,
  WORD_ATTACH_GENERATION,
  WORD_GUEST_FRAME_SEQ,
  WORD_NAMESPACE_EPOCH,
  WORD_OWNER_EPOCH,
  WORD_STATE,
} from "../vfs/transport/index.js"
import {
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_ARG2_HI,
  WORD_ARG2_LO,
  WORD_AUX_LEN,
  WORD_CANCEL,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_OPCODE,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  StatFlagBit,
  WriteFlag,
  ReplyFlagBit,
  WORD_REPLY_FLAGS,
  loadI64,
  storeI64,
} from "../vfs/transport/lane-layout.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

async function expectErrno(promise: Promise<unknown>, expected: ErrnoCode): Promise<void> {
  try {
    await promise
    throw new Error(`Expected VfsErrnoError(${expected}), succeeded`)
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect((err as VfsErrnoError).errno).toBe(expected)
  }
}

/** Fail with `label` if `promise` has not settled within `ms`, instead of a bare test timeout. */
function hangCap<T>(promise: Promise<T>, label: string, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const capped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hang cap (${ms} ms): ${label}`)), ms)
  })
  return Promise.race([promise, capped]).finally(() => clearTimeout(timer))
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for lane state transition")
    await new Promise((r) => setTimeout(r, 1))
  }
}

function ringRawDoorbell(ctrl: Int32Array, port: MessagePort): void {
  const prev = Atomics.compareExchange(
    ctrl,
    WORD_DOORBELL_STATE,
    DoorbellState.IDLE,
    DoorbellState.SCHEDULED,
  )
  if (prev === DoorbellState.IDLE) port.postMessage(0)
}

function postRawRequest(
  ctrl: Int32Array,
  port: MessagePort,
  inc: number,
  opcode: number,
  fd: number,
  total: number,
  frameLen: number,
): void {
  Atomics.store(ctrl, WORD_OPCODE, opcode)
  Atomics.store(ctrl, WORD_FLAGS, 0)
  storeI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI, BigInt(fd))
  storeI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI, 0n)
  storeI64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI, BigInt(total))
  Atomics.store(ctrl, WORD_FRAME_LEN, frameLen)
  Atomics.store(ctrl, WORD_AUX_LEN, 0)
  Atomics.store(ctrl, WORD_CANCEL, 0)
  Atomics.store(ctrl, WORD_GUEST_FRAME_SEQ, 0)
  Atomics.store(ctrl, WORD_REQUEST_INCARNATION, inc)
  Atomics.store(ctrl, WORD_STATE, LaneState.REQUEST_READY)
  ringRawDoorbell(ctrl, port)
}

function attachGuest(
  supervisor: LaneSupervisor,
  dispatcher: VfsKernelDispatcher,
  caller: typeof ROOT_CALLER,
): { readonly laneId: number; readonly ctrl: Int32Array; readonly guest: VfsGuestClient } {
  const lane = supervisor.admitLane()
  const ch = new MessageChannel()
  dispatcher.attachLane(lane.view, ch.port1, { caller })
  const guest = new VfsGuestClient({
    laneId: lane.view.laneId,
    sab: lane.view.sab,
    doorbellPort: ch.port2,
    ownerEpoch: lane.ownerEpoch,
    caller,
  })
  return { laneId: lane.view.laneId, ctrl: lane.view.ctrl, guest }
}

test("a guest filesystem request rings the native port with no atomic waiter", async () => {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const supervisor = new LaneSupervisor({ maxLanes: 1, ownerEpoch: 7 })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { useWaitAsyncDoorbell: false })
  const { guest, laneId } = attachGuest(supervisor, dispatcher, ROOT_CALLER)
  const { postMessage, close } = MessagePort.prototype
  MessagePort.prototype.postMessage = () => {
    throw new Error("replacement MessagePort.postMessage used by the VFS doorbell")
  }
  try {
    await guest.mkdir("/doorbell", 0o755)
    expect((await guest.stat("/doorbell")).kind).toBe("directory")
    MessagePort.prototype.close = () => {
      throw new Error("replacement MessagePort.close used by the VFS client")
    }
    guest.close()
  } finally {
    MessagePort.prototype.postMessage = postMessage
    MessagePort.prototype.close = close
    guest.close()
    dispatcher.detachLane(laneId)
  }
})

/** Flush queued MessagePort deliveries on the current event loop. */
async function flushPortTurn(): Promise<void> {
  const probe = new MessageChannel()
  await new Promise<void>((resolve) => {
    probe.port1.onmessage = () => resolve()
    probe.port2.postMessage(0)
  })
  probe.port1.close()
  probe.port2.close()
}

/** Pause `statPathWithCacheability` after its real lookup when the requested path matches `match`. */
function pauseStatLookup(engine: VfsEngine, match: string) {
  const original = engine.wasiOpsHost.bind(engine)
  const paused = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let armed = true
  engine.wasiOpsHost = (() => {
    const host = original()
    const resolve = host.resolve.bind(host)
    return {
      ...host,
      async resolve(rawPath, policy) {
        const result = await resolve(rawPath, policy)
        if (armed && dec.decode(rawPath) === match) {
          armed = false
          paused.resolve()
          await release.promise
        }
        return result
      },
    }
  }) as typeof engine.wasiOpsHost
  return {
    paused: paused.promise,
    release: () => release.resolve(),
    restore: () => {
      engine.wasiOpsHost = original
    },
  }
}

for (const useWaitAsyncDoorbell of [true, false]) {
  const doorbell = useWaitAsyncDoorbell ? "an atomic waiter" : "the port"
  test(`re-attaching a lane retires its previous attachment (doorbell: ${doorbell})`, async () => {
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
    const supervisor = new LaneSupervisor({ maxLanes: 1, ownerEpoch: 3 })
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, { useWaitAsyncDoorbell })
    const { guest, laneId, ctrl } = attachGuest(supervisor, dispatcher, ROOT_CALLER)
    await guest.mkdir("/first", 0o755)
    await guest.stat("/first")
    // Let the attachment re-arm its doorbell waiter after the last reply.
    await new Promise((resolve) => setTimeout(resolve, 0))

    const lane = supervisor.registerExternalLane(laneId, ctrl.buffer as SharedArrayBuffer)
    const first = Reflect.get(guest, "port") as MessagePort
    const ch = new MessageChannel()
    const nextGen = beginLaneAttach(lane.view.sab)
    await hangCap(
      dispatcher.attachLaneSettled(lane.view, ch.port1, {
        caller: ROOT_CALLER,
        generation: nextGen,
      }),
      "re-attach settled",
    )
    const next = new VfsGuestClient({
      laneId,
      sab: lane.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: lane.ownerEpoch,
      caller: ROOT_CALLER,
      attachGeneration: nextGen,
    })
    try {
      expect(laneCancelHookCount(dispatcher, ROOT_CALLER.contextKey, laneId)).toBe(1)
      // The new client's first request carries incarnation 1, below the old attachment's last.
      expect((await hangCap(next.stat("/first"), "new client's first stat")).kind).toBe("directory")
      await hangCap(next.mkdir("/second", 0o755), "new client's mkdir")
      expect((await hangCap(next.stat("/second"), "new client's second stat")).kind).toBe(
        "directory",
      )
      // Publish a claimable STAT_AT request without ringing the new doorbell: posting to the retired
      // port must NOT wake the dispatcher, while ringing the new port claims and completes it.
      const pathBytes = enc.encode("/first")
      lane.view.payload.set(pathBytes, 0)
      Atomics.store(lane.view.ctrl, WORD_OPCODE, VfsOpcode.STAT_AT)
      Atomics.store(lane.view.ctrl, WORD_FLAGS, StatFlagBit.FOLLOW | StatFlagBit.ROOTED)
      storeI64(lane.view.ctrl, WORD_ARG0_LO, WORD_ARG0_HI, -1n)
      Atomics.store(lane.view.ctrl, WORD_FRAME_LEN, pathBytes.byteLength)
      Atomics.store(lane.view.ctrl, WORD_AUX_LEN, 0)
      Atomics.store(lane.view.ctrl, WORD_CANCEL, 0)
      Atomics.store(lane.view.ctrl, WORD_GUEST_FRAME_SEQ, 0)
      Atomics.store(lane.view.ctrl, WORD_REQUEST_INCARNATION, 99)
      Atomics.store(lane.view.ctrl, WORD_STATE, LaneState.REQUEST_READY)
      first.postMessage(0)
      await flushPortTurn()
      await flushPortTurn()
      expect(Atomics.load(lane.view.ctrl, WORD_STATE)).toBe(LaneState.REQUEST_READY)

      ch.port2.postMessage(0)
      await hangCap(
        (async () => {
          while (Atomics.load(lane.view.ctrl, WORD_STATE) !== LaneState.DONE) {
            await flushPortTurn()
          }
        })(),
        "new port completes probe request",
      )
      expect(Atomics.load(lane.view.ctrl, WORD_ERRNO)).toBe(0)
      Atomics.store(lane.view.ctrl, WORD_STATE, LaneState.IDLE)
    } finally {
      next.close()
      guest.close()
      await dispatcher.detachLaneSettled(laneId)
    }
    expect(laneCancelHookCount(dispatcher, ROOT_CALLER.contextKey, laneId)).toBe(0)
  })
}

test("re-attach joins an in-flight stat lookup before the replacement can publish or receive bytes", async () => {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const supervisor = new LaneSupervisor({ maxLanes: 1, ownerEpoch: 5 })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { useWaitAsyncDoorbell: true })
  const { guest, laneId, ctrl } = attachGuest(supervisor, dispatcher, ROOT_CALLER)
  await guest.mkdir("/dir", 0o755)
  const fd = await guest.open("/file", { access: "write", create: true, mode: 0o644 })
  await guest.write(fd, enc.encode("hello"))
  await guest.closeFd(fd)

  const hook = pauseStatLookup(engine, "/dir")
  const ch = new MessageChannel()
  let next: VfsGuestClient | undefined
  try {
    void guest.stat("/dir").catch(() => {})
    await hangCap(hook.paused, "old stat paused after lookup")
    guest.close()

    const lane = supervisor.registerExternalLane(laneId, ctrl.buffer as SharedArrayBuffer)
    const nextGen = beginLaneAttach(lane.view.sab)
    let attachResolved = false
    const reattach = dispatcher
      .attachLaneSettled(lane.view, ch.port1, { caller: ROOT_CALLER, generation: nextGen })
      .then((attached) => {
        attachResolved = true
        return attached
      })
    next = new VfsGuestClient({
      laneId,
      sab: lane.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: lane.ownerEpoch,
      caller: ROOT_CALLER,
      attachGeneration: nextGen,
    })
    let nextSettled = false
    const nextStat = next.stat("/file").finally(() => {
      nextSettled = true
    })
    await flushPortTurn()
    expect(attachResolved).toBe(false)
    expect(nextSettled).toBe(false)
    expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.IN_PROGRESS)
    expect(Atomics.load(ctrl, WORD_ATTACH_GENERATION)).toBeLessThan(nextGen)

    hook.release()
    expect(await hangCap(reattach, "re-attach after old lookup settled")).toBe(true)
    const stat = await hangCap(nextStat, "replacement stat /file")
    await hangCap(dispatcher.drain(), "dispatcher drain")
    expect(stat.kind).toBe("file")
    expect(stat.size).toBe(5n)
  } finally {
    hook.release()
    hook.restore()
    next?.close()
    guest.close()
    ch.port1.close()
    ch.port2.close()
    await dispatcher.detachLaneSettled(laneId)
  }
})

class PausedReadDriver extends TmpfsDriver {
  readonly started = Promise.withResolvers<void>()
  readonly resume = Promise.withResolvers<void>()

  override async readPages(...args: Parameters<TmpfsDriver["readPages"]>) {
    this.started.resolve()
    await this.resume.promise
    return super.readPages(...args)
  }
}

test("detaching during the final read leaves discarded bytes for a duplicate descriptor", async () => {
  const engine = new VfsEngine()
  const driver = new PausedReadDriver({ budget: engine.tmpfsBudget })
  const mount = await engine.mount({ at: "/", driver })
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor)
  const reader = attachGuest(supervisor, dispatcher, ROOT_CALLER)
  const peer = attachGuest(supervisor, dispatcher, ROOT_CALLER)
  try {
    const fd = await reader.guest.open("/shared", { access: "readwrite", create: true })
    await reader.guest.write(fd, enc.encode("prefix-tail"))
    await reader.guest.seek(fd, 7n, "set")
    const dup = await peer.guest.dup(fd)
    const bytes = new Uint8Array(4)
    const read = reader.guest.read(fd, bytes).catch((error: unknown) => error)
    await hangCap(driver.started.promise, "final page read started")
    const detached = dispatcher.detachLaneSettled(reader.laneId)
    driver.resume.resolve()
    await detached
    expect(await read).toBeInstanceOf(VfsOwnerLostError)
    expect(await peer.guest.seek(dup, 0n, "current")).toBe(7n)
    expect(await peer.guest.read(dup, bytes)).toBe(4)
    expect(dec.decode(bytes)).toBe("tail")
    expect(await peer.guest.seek(fd, 0n, "current")).toBe(11n)
  } finally {
    driver.resume.resolve()
    reader.guest.close()
    peer.guest.close()
    await dispatcher.close()
    await engine.unmount(mount.id)
  }
})

/** A driver whose storage goes away: every read after `lose()` meets the owner's loss. */
class LostStorageDriver extends TmpfsDriver {
  private lost = false

  lose(): void {
    this.lost = true
  }

  override async readPages(...args: Parameters<TmpfsDriver["readPages"]>) {
    if (this.lost) throw new VfsOwnerLostError("OPFS volume waffle-disks/lost is gone")
    return super.readPages(...args)
  }
}

test("a request that meets lost storage retires its lane with OWNER_LOST, never an errno", async () => {
  const engine = new VfsEngine()
  const driver = new LostStorageDriver({ budget: engine.tmpfsBudget })
  const mount = await engine.mount({ at: "/", driver })
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor)
  const { guest, ctrl } = attachGuest(supervisor, dispatcher, ROOT_CALLER)
  try {
    const fd = await guest.open("/lost", { access: "readwrite", create: true })
    await guest.write(fd, enc.encode("bytes"))
    await guest.seek(fd, 0n, "set")
    driver.lose()
    const read = await guest.read(fd, new Uint8Array(5)).catch((error: unknown) => error)
    expect(read).toBeInstanceOf(VfsOwnerLostError)
    expect(Atomics.load(ctrl, WORD_STATE)).toBe(LaneState.OWNER_LOST)
  } finally {
    guest.close()
    await dispatcher.close()
    await engine.unmount(mount.id)
  }
})

test("detachLaneSettled waits for an earlier retired attachment's in-flight task", async () => {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const supervisor = new LaneSupervisor({ maxLanes: 1, ownerEpoch: 5 })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { useWaitAsyncDoorbell: true })
  const { guest, laneId, ctrl } = attachGuest(supervisor, dispatcher, ROOT_CALLER)
  await guest.mkdir("/dir", 0o755)

  const hook = pauseStatLookup(engine, "/dir")
  const ch = new MessageChannel()
  let next: VfsGuestClient | undefined
  try {
    void guest.stat("/dir").catch(() => {})
    await hangCap(hook.paused, "old stat paused after lookup")
    guest.close()

    const lane = supervisor.registerExternalLane(laneId, ctrl.buffer as SharedArrayBuffer)
    const nextGen = beginLaneAttach(lane.view.sab)
    const reattach = dispatcher.attachLaneSettled(lane.view, ch.port1, {
      caller: ROOT_CALLER,
      generation: nextGen,
    })
    next = new VfsGuestClient({
      laneId,
      sab: lane.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: lane.ownerEpoch,
      caller: ROOT_CALLER,
      attachGeneration: nextGen,
    })
    const nextStatError = next.stat("/dir").then(
      () => undefined,
      (error: unknown) => error,
    )

    let detachResolved = false
    const detaching = dispatcher.detachLaneSettled(laneId).then(() => {
      detachResolved = true
    })
    await flushPortTurn()
    expect(detachResolved).toBe(false)

    hook.release()
    await hangCap(detaching, "detach settled after old task finished")
    expect(await hangCap(reattach, "superseded re-attach settled")).toBe(false)
    expect(await hangCap(nextStatError, "detached replacement fails")).toBeInstanceOf(
      VfsOwnerLostError,
    )
  } finally {
    hook.release()
    hook.restore()
    next?.close()
    guest.close()
    ch.port1.close()
    ch.port2.close()
    await dispatcher.detachLaneSettled(laneId)
  }
})

describe("VFS Phase 1 Transport & Ownership", () => {
  test("68 KiB lane budget, coalesced doorbell, multi-frame >64 KiB readv/writev, and fused readFile", async () => {
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
    const supervisor = new LaneSupervisor({ maxLanes: 2, ownerEpoch: 7 })
    const dispatcher = new VfsKernelDispatcher(engine, supervisor)

    const lane1 = supervisor.admitLane()
    expect(lane1.view.sab.byteLength).toBe(LANE_TOTAL_BYTES)
    expect(LANE_TOTAL_BYTES).toBe(68 * 1024)
    // Thread images at the page cap each hold a lane beside the process images' lanes.
    expect(MAX_ADMITTED_LANES).toBeGreaterThan(MAX_RUNTIME_THREADS)

    const lane2 = supervisor.admitLane()
    expect(() => supervisor.admitLane()).toThrow(VfsErrnoError) // maxLanes enforced!
    supervisor.releaseLane(lane2.view.laneId)

    const ch = new MessageChannel()
    dispatcher.attachLane(lane1.view, ch.port1)
    const guest = new VfsGuestClient({
      laneId: lane1.view.laneId,
      sab: lane1.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: lane1.ownerEpoch,
      caller: ROOT_CALLER,
    })

    // Multi-frame writev + readv > 64 KiB (220 KiB across 4 frames via scatter/gather iovecs)
    await guest.mkdir("/data", 0o755)
    const fd = await guest.open("/data/blob.bin", {
      access: "readwrite",
      create: true,
      truncate: true,
    })
    const partA = new Uint8Array(70_000).fill(0x11)
    const partB = new Uint8Array(80_000).fill(0x22)
    const partC = new Uint8Array(70_000).fill(0x33)
    const wrote = await guest.writev(fd, [partA, partB, partC])
    expect(wrote).toBe(220_000)

    await guest.seek(fd, 0n, "set")
    const rA = new Uint8Array(70_000)
    const rB = new Uint8Array(80_000)
    const rC = new Uint8Array(70_000)
    const readN = await guest.readv(fd, [rA, rB, rC])
    expect(readN).toBe(220_000)
    expect(rA[0]).toBe(0x11)
    expect(rA[69_999]).toBe(0x11)
    expect(rB[0]).toBe(0x22)
    expect(rC[0]).toBe(0x33)
    expect(rC[69_999]).toBe(0x33)

    // Positioned pread/pwrite preserves shared OFD offset
    const patch = enc.encode("PATCH!")
    expect(await guest.write(fd, patch, 100_000n)).toBe(6)
    const verifyPatch = new Uint8Array(6)
    expect(await guest.read(fd, verifyPatch, 100_000n)).toBe(6)
    expect(dec.decode(verifyPatch)).toBe("PATCH!")
    await guest.closeFd(fd)

    // Explicit fused readFile convenience RPC (both small 1-frame and >64 KiB multi-frame)
    const smallFd = await guest.open("/data/small.txt", { access: "write", create: true })
    await guest.write(smallFd, enc.encode("hello-fused"))
    await guest.closeFd(smallFd)
    const fusedSmall = await guest.readFile("/data/small.txt")
    expect(dec.decode(fusedSmall.bytes)).toBe("hello-fused")
    expect(fusedSmall.version.file.length).toBeGreaterThan(0)

    const fusedLarge = await guest.readFile("/data/blob.bin")
    expect(fusedLarge.bytes.byteLength).toBe(220_000)
    expect(dec.decode(fusedLarge.bytes.subarray(100_000, 100_006))).toBe("PATCH!")

    // Cross-mount operations, symlink/readlink, hardlink, rename, readdir
    await guest.symlink("small.txt", "/data/sym.txt")
    expect(dec.decode(await guest.readlink("/data/sym.txt"))).toBe("small.txt")
    await guest.link("/data/small.txt", "/data/hard.txt")
    await guest.rename("/data/hard.txt", "/data/hard2.txt")
    const entries = await guest.readdir("/data")
    expect(entries.map((e) => dec.decode(e.name))).toEqual([
      "blob.bin",
      "hard2.txt",
      "small.txt",
      "sym.txt",
    ])

    // Cross-mount rename returns EXDEV, while same-child-mount rename succeeds!
    const childMnt = await engine.mount({
      at: "/child",
      driver: new TmpfsDriver({ budget: engine.tmpfsBudget }),
      createMountPoint: true,
    })
    const cf = await guest.open("/child/one.txt", { access: "write", create: true })
    await guest.write(cf, enc.encode("on-child"))
    await guest.closeFd(cf)
    await guest.rename("/child/one.txt", "/child/two.txt")
    expect(dec.decode((await guest.readFile("/child/two.txt")).bytes)).toBe("on-child")
    await expectErrno(guest.rename("/child/two.txt", "/data/moved.txt"), Errno.EXDEV)
    await guest.symlink("/child/two.txt", "/data/jump")
    await guest.symlink("jump", "/data/chain")
    await guest.link("/data/chain", "/child/linked", true)
    expect(dec.decode((await guest.readFile("/child/linked")).bytes)).toBe("on-child")
    await expectErrno(guest.link("/data/chain", "/data/wrong", true), Errno.EXDEV)
    await expectErrno(guest.link("/data/missing", "/absent/link", true), Errno.ENOENT)
    await expectErrno(guest.link("/data/chain/", "/child/bad", true), Errno.ENOTDIR)
    await expectErrno(guest.readFile("/data/wrong"), Errno.ENOENT)
    await engine.unmount(childMnt.id)

    guest.close()
    await dispatcher.close()
  })

  test("a guest stat cached during publication is invalidated by rollback", async () => {
    await using volume = await publicationVolume()
    const supervisor = new LaneSupervisor()
    const dispatcher = new VfsKernelDispatcher(volume.engine, supervisor)
    const { guest } = attachGuest(supervisor, dispatcher, ROOT_CALLER)
    try {
      const lookup = () => guest.stat("/link", false)
      await expectErrno(lookup(), Errno.ENOENT)
      const gate = volume.disk.holdRoot()
      const change = observePublication(volume.link())
      await gate.entered.promise
      await drain()
      expect((await lookup()).kind).toBe("symlink")
      const before = guest.cacheStats.hits
      expect((await lookup()).kind).toBe("symlink")
      expect(guest.cacheStats.hits).toBe(before + 1)
      volume.disk.faults.failMetaWrite = true
      gate.release.resolve()
      await expectErrno(change.work, Errno.EIO)
      await expectErrno(lookup(), Errno.ENOENT)
    } finally {
      volume.disk.resume()
      guest.close()
      await dispatcher.close()
    }
  })

  test("namespaceEpoch guest stat/ENOENT cache invalidates on every mutation, mount/unmount, metadata change, host write, virtual mount, and 31-bit wrap", async () => {
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
    const procDriver = new ProcfsDriver(
      {
        listPids: () => [42],
        lastPid: () => 0,
        setComm: () => {
          throw new Error("unexpected comm write")
        },
        cpuTicks: (cpus) => Array<number>(cpus).fill(0),
        loadAverages: () => "0.00 0.00 0.00",
        taskCounts: () => ({ running: 0, tasks: 0 }),
        selfPid: (caller) => caller.contextKey,
        getProcess: (pid) =>
          pid === 42
            ? {
                pid: 42,
                tids: [42],
                ppid: 1,
                uid: 0,
                gid: 0,
                pgid: 1,
                sid: 1,
                state: "R",
                zombie: false,
                image: 1,
                comm: enc.encode("sh"),
                cmdline: enc.encode("sh"),
                exePath: enc.encode("/bin/sh"),
                memoryPages: 0,
                userTicks: 0,
                childTicks: 0,
                terminal: undefined,
                started: 0,
                fds: [],
              }
            : undefined,
      },
      PROCFS_OPTIONS,
    )
    await engine.mount({ at: "/proc", driver: procDriver, createMountPoint: true })
    await engine.mount({ at: "/dev", driver: new DevfsDriver(), createMountPoint: true })

    const supervisor = new LaneSupervisor({ ownerEpoch: 1, initialNamespaceEpoch: 1 })
    const dispatcher = new VfsKernelDispatcher(engine, supervisor)
    const lane = supervisor.admitLane()
    const ch = new MessageChannel()
    dispatcher.attachLane(lane.view, ch.port1, { caller: { ...ROOT_CALLER, contextKey: 77 } })
    const guest = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: lane.ownerEpoch,
      caller: ROOT_CALLER,
    })

    // 1. ENOENT cached on tmpfs -> second call hits cache without RPC
    await expectErrno(guest.stat("/missing.txt"), Errno.ENOENT)
    const hitsAfterFirst = guest.cacheStats.hits
    await expectErrno(guest.stat("/missing.txt"), Errno.ENOENT)
    expect(guest.cacheStats.hits).toBe(hitsAfterFirst + 1)

    // 2. Host creates /missing.txt directly on VfsEngine -> bumps namespaceEpoch -> cache invalidated!
    const rootCap = await engine.openRoot("/")
    const hostFd = await rootCap.open("missing.txt", { access: "write", create: true })
    await hostFd.write(enc.encode("abc"))
    await hostFd.close()
    const createdStat = await guest.stat("/missing.txt")
    expect(createdStat.size).toBe(3n)

    // Second stat hits cache
    const hitsBeforeMeta = guest.cacheStats.hits
    expect((await guest.stat("/missing.txt")).size).toBe(3n)
    expect(guest.cacheStats.hits).toBe(hitsBeforeMeta + 1)

    // 3. chmod invalidates cache
    await guest.chmod("/missing.txt", 0o600)
    expect((await guest.stat("/missing.txt")).mode & 0o777).toBe(0o600)

    // 4. setTimes invalidates cache
    await guest.setTimes("/missing.txt", 123_000n, 456_000n)
    expect((await guest.stat("/missing.txt")).mtimeNs).toBe(456_000n)

    // 5. truncate invalidates cache
    await guest.truncate("/missing.txt", 1n)
    expect((await guest.stat("/missing.txt")).size).toBe(1n)

    // 6. write via FD invalidates cache
    const wfd = await guest.open("/missing.txt", { access: "write", append: true })
    await guest.write(wfd, enc.encode("xyz"))
    await guest.closeFd(wfd)
    expect((await guest.stat("/missing.txt")).size).toBe(4n)

    // 7. mount & unmount invalidate cache
    await rootCap.mkdir("sub")
    const subBefore = await guest.stat("/sub")
    const subMnt = await engine.mount({
      at: "/sub",
      driver: new TmpfsDriver({ budget: engine.tmpfsBudget }),
    })
    const subMounted = await guest.stat("/sub")
    expect(subMounted.dev).not.toBe(subBefore.dev)
    await engine.unmount(subMnt.id)
    const subUnmounted = await guest.stat("/sub")
    expect(subUnmounted.dev).toBe(subBefore.dev)

    // 8. Virtual drivers (procfs / devfs) are NEVER cached (neither hit nor ENOENT!)
    const hitsBeforeVirtual = guest.cacheStats.hits
    await guest.stat("/proc/42/status")
    await guest.stat("/proc/42/status")
    await expectErrno(guest.stat("/proc/9999"), Errno.ENOENT)
    await expectErrno(guest.stat("/proc/9999"), Errno.ENOENT)
    await guest.stat("/dev/null")
    await guest.stat("/dev/null")
    expect(guest.cacheStats.hits).toBe(hitsBeforeVirtual)

    await rootCap.close()
    guest.close()
    await dispatcher.close()

    // 9. 31-bit epoch wrap transitions WORD_NAMESPACE_EPOCH safely to sentinel 0 (disabled)
    const wrapEngine = new VfsEngine()
    await wrapEngine.mount({
      at: "/",
      driver: new TmpfsDriver({ budget: wrapEngine.tmpfsBudget }),
    })
    const wrapSup = new LaneSupervisor({
      ownerEpoch: 2,
      initialNamespaceEpoch: NAMESPACE_EPOCH_WRAP_LIMIT - 2,
    })
    const wrapDisp = new VfsKernelDispatcher(wrapEngine, wrapSup)
    const wrapLane = wrapSup.admitLane()
    const wch = new MessageChannel()
    wrapDisp.attachLane(wrapLane.view, wch.port1)
    const wrapGuest = new VfsGuestClient({
      laneId: wrapLane.view.laneId,
      sab: wrapLane.view.sab,
      doorbellPort: wch.port2,
      ownerEpoch: wrapLane.ownerEpoch,
      caller: ROOT_CALLER,
    })

    await wrapGuest.mkdir("/a")
    await wrapGuest.stat("/a")
    await wrapGuest.mkdir("/b") // reaches WRAP_LIMIT -> transitions permanently to 0 (disabled)
    expect(Atomics.load(wrapLane.view.ctrl, WORD_NAMESPACE_EPOCH)).toBe(NAMESPACE_EPOCH_DISABLED)
    const hitsAtDisable = wrapGuest.cacheStats.hits
    await wrapGuest.stat("/a")
    await wrapGuest.stat("/a")
    expect(wrapGuest.cacheStats.hits).toBe(hitsAtDisable)

    wrapGuest.close()
    await wrapDisp.close()
  })

  test("signal cancellation arbitrates parked flock -> EINTR, and supervisor terminateOwner wakes blocked guest with OWNER_LOST", async () => {
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
    const supervisor = new LaneSupervisor({ ownerEpoch: 3 })
    const dispatcher = new VfsKernelDispatcher(engine, supervisor)

    const l1 = supervisor.admitLane()
    const l2 = supervisor.admitLane()
    const ch1 = new MessageChannel()
    const ch2 = new MessageChannel()
    dispatcher.attachLane(l1.view, ch1.port1, { caller: { ...ROOT_CALLER, contextKey: 10 } })
    dispatcher.attachLane(l2.view, ch2.port1, { caller: { ...ROOT_CALLER, contextKey: 20 } })

    const g1 = new VfsGuestClient({
      laneId: l1.view.laneId,
      sab: l1.view.sab,
      doorbellPort: ch1.port2,
      ownerEpoch: l1.ownerEpoch,
      caller: { ...ROOT_CALLER, contextKey: 10 },
    })
    const g2 = new VfsGuestClient({
      laneId: l2.view.laneId,
      sab: l2.view.sab,
      doorbellPort: ch2.port2,
      ownerEpoch: l2.ownerEpoch,
      caller: { ...ROOT_CALLER, contextKey: 20 },
    })

    const fd1 = await g1.open("/lock.txt", { access: "readwrite", create: true })
    await g1.flock(fd1, "exclusive")
    const fd2 = await g2.open("/lock.txt", { access: "readwrite" })

    // 1. Parked flock on lane 2 interrupted cleanly by requestCancel() -> EINTR
    const parkedLock = g2.flock(fd2, "exclusive", false)
    await new Promise((r) => setTimeout(r, 15))
    g2.requestCancel()
    await expectErrno(parkedLock, Errno.EINTR)

    // 2. Parked flock on lane 2 woken immediately by supervisor.terminateOwner() -> OWNER_LOST!
    const blockedBeforeCrash = g2.flock(fd2, "exclusive", false)
    await new Promise((r) => setTimeout(r, 15))
    supervisor.terminateOwner("kernel crashed")
    expect(Atomics.load(l2.view.ctrl, WORD_OWNER_EPOCH)).toBe(0)
    await expect(blockedBeforeCrash).rejects.toBeInstanceOf(VfsOwnerLostError)
    // Subsequent guest calls also fail immediately with OWNER_LOST (never hitting cache!)
    await expect(g1.stat("/lock.txt")).rejects.toBeInstanceOf(VfsOwnerLostError)

    g1.close()
    g2.close()
    await dispatcher.close()
  })

  test("real dedicated Worker thread executes blocking Atomics.wait sync syscalls and wakes on OWNER_LOST", async () => {
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
    const rootCap = await engine.openRoot("/")
    const f = await rootCap.open("from-host.txt", { access: "write", create: true })
    await f.write(enc.encode("hello-sync-worker"))
    await f.close()
    const lockHold = await rootCap.open("owner-loss.lock", { access: "readwrite", create: true })
    await lockHold.lock({ style: "flock", type: "exclusive" })

    const supervisor = new LaneSupervisor({ ownerEpoch: 11 })
    const dispatcher = new VfsKernelDispatcher(engine, supervisor)
    const lane = supervisor.admitLane()
    const ch = new MessageChannel()
    dispatcher.attachLane(lane.view, ch.port1, { caller: { ...ROOT_CALLER, contextKey: 77 } })

    const workerUrl = new URL("./fixtures/vfs-sync-guest-worker.ts", import.meta.url)
    const worker = new Worker(workerUrl.href, { type: "module" })
    try {
      let resolveBlocking!: (msg: Record<string, unknown>) => void
      const blockingReady = new Promise<Record<string, unknown>>((resolve) => {
        resolveBlocking = resolve
      })
      const done = new Promise<Record<string, unknown>>((resolve, reject) => {
        worker.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as Record<string, unknown>
          if (msg.stage === "blocking-on-lock") resolveBlocking(msg)
          else resolve(msg)
        }
        worker.onerror = (ev) => reject(new Error(ev.message))
      })
      worker.postMessage(
        { laneId: lane.view.laneId, sab: lane.view.sab, ownerEpoch: lane.ownerEpoch },
        [ch.port2],
      )
      const mid = await blockingReady
      expect(mid.fusedText).toBe("hello-sync-worker")
      expect(mid.wroteBytes).toBe(140_000)
      expect(mid.readBytes).toBe(140_000)
      expect(mid.statCacheHits).toBeGreaterThanOrEqual(1)

      // Give the Worker a brief moment to enter blocking Atomics.wait inside flockSync, then terminate!
      await new Promise((r) => setTimeout(r, 20))
      supervisor.terminateOwner("simulated kernel crash")
      const finalMsg = await done
      expect(finalMsg.ownerLostCaught).toBe(true)
    } finally {
      worker.terminate()
      await lockHold.close()
      await rootCap.close()
      await dispatcher.close()
    }
  })

  test("ownership: two-slot tombstone removal and scoped RuntimeView", async () => {
    // 1. Two-slot physically authorized OPFS removal (with partial-failure resume!)
    const wsInfo = {
      id: "ws-rm",
      name: "ws-rm",
      backend: "opfs" as const,
      format: "waffle-diskfs-v1" as const,
      retention: "persistent" as const,
      metadata: { keep: false },
      metadataVersion: 1,
    }
    const slotRows: [CatalogRow, CatalogRow] = [
      { state: "active", info: wsInfo },
      { state: "active", info: wsInfo },
    ]
    let activeSlot: 0 | 1 = 1
    let dirPresent = true
    let failFirstDirRemove = true
    const removalLog: string[] = []
    const writeSlot = (row: CatalogRow) => {
      activeSlot = activeSlot === 0 ? 1 : 0
      slotRows[activeSlot] = row
    }
    const removalOps: WorkspaceRemovalOps = {
      async lockExclusive(_id, onLocked) {
        onLocked?.()
        removalLog.push("lock")
        return async () => {
          removalLog.push("unlock")
        }
      },
      async readDurableEntry() {
        return {
          row: slotRows[activeSlot],
          bothSlotsDeleted: slotRows[0].state === "deleted" && slotRows[1].state === "deleted",
        }
      },
      async authorizePhysicalMeta() {
        removalLog.push("meta-open")
        return async () => {
          removalLog.push("meta-close")
        }
      },
      async writeDeleting(_id, authorized) {
        writeSlot({ state: "deleting", authorized, info: { ...wsInfo, metadata: {} } })
        removalLog.push(`deleting:${authorized}`)
      },
      async writeDeleted() {
        writeSlot({ state: "deleted", info: { ...wsInfo, metadata: {} } })
        removalLog.push("deleted")
      },
      async deleteDraftRow() {},
      async removeVolumeDirectory() {
        // Invariant: BOTH catalog slots MUST be durably deleting (authorized: true) before directory removal!
        expect(slotRows[activeSlot]).toMatchObject({ state: "deleting", authorized: true })
        if (failFirstDirRemove) {
          failFirstDirRemove = false
          throw new VfsErrnoError(Errno.EIO, "Simulated partial OPFS directory removal failure")
        }
        dirPresent = false
        removalLog.push("rm-dir")
      },
    }

    // Mounted volume refuses removal with EBUSY
    await expectErrno(
      removeWorkspace("ws-rm", removalOps, { isMountedInRuntime: () => true }),
      Errno.EBUSY,
    )
    // First attempt authorizes under meta SAH, closes meta, then fails on removeVolumeDirectory!
    await expectErrno(removeWorkspace("ws-rm", removalOps), Errno.EIO)
    expect(slotRows[activeSlot]).toMatchObject({ state: "deleting", authorized: true })
    expect(dirPresent).toBe(true)
    // Retry resumes from authorized: true without re-opening meta, removes dir, writes BOTH deleted slots!
    const rmRes = await removeWorkspace("ws-rm", removalOps)
    expect(rmRes.resumedFromDeleting).toBe(true)
    expect(dirPresent).toBe(false)
    expect(slotRows[0].state).toBe("deleted")
    expect(slotRows[1].state).toBe("deleted")
    expect(removalLog[removalLog.length - 1]).toBe("unlock")

    // 2. Scoped RuntimeView MessagePorts: readOnly enforced, confined to rootPath, revoked on terminateOwner
    const viewEngine = new VfsEngine()
    await viewEngine.mount({
      at: "/",
      driver: new TmpfsDriver({ budget: viewEngine.tmpfsBudget }),
    })
    const vr = await viewEngine.openRoot("/")
    await vr.mkdir("proj")
    const vf = await vr.open("proj/app.txt", { access: "write", create: true })
    await vf.write(enc.encode("scoped-ok"))
    await vf.close()
    await vr.close()

    const viewSup = new LaneSupervisor({ ownerEpoch: 5 })
    const viewHost = new RuntimeViewHost(viewEngine, viewSup)
    const { clientPort } = await viewHost.openScopedView({
      viewId: "popout-1",
      rootPath: "/proj",
      readOnly: true,
      caller: ROOT_CALLER,
    })
    const viewClient = new RuntimeViewClient(clientPort)
    expect(dec.decode((await viewClient.readFile("app.txt")).bytes)).toBe("scoped-ok")
    await expectErrno(viewClient.writeFile("hack.txt", enc.encode("no")), Errno.EROFS)

    // Owner termination immediately revokes view grants and rejects with OWNER_LOST
    viewSup.terminateOwner("tab reload")
    await new Promise((r) => setTimeout(r, 15))
    await expect(viewClient.readFile("app.txt")).rejects.toBeInstanceOf(VfsOwnerLostError)
    viewClient.close()
    await viewHost.close()
  })

  test("cred-gen cache, kernel-owned auth & groups, EBUSY overlap, framed OFD/append/cancel, detach & I/O isolation, partial DELETED slot, view race, and fused ceiling", async () => {
    // 1. Credential generation, kernel-owned groups/FD isolation, EBUSY overlap, fused ceiling
    {
      const engine = new VfsEngine()
      await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
      const rootCap = await engine.openRoot("/")
      await rootCap.mkdir("priv", { mode: 0o700 })
      const sf = await rootCap.open("priv/secret.txt", {
        access: "write",
        create: true,
        mode: 0o600,
      })
      await sf.write(enc.encode("top-secret"))
      await sf.close()
      const grpRootCap = await engine.openRoot("/", {}, { ...ROOT_CALLER, gid: 2000 })
      const gf = await grpRootCap.open("group-only.txt", {
        access: "write",
        create: true,
        mode: 0o640,
      })
      await gf.write(enc.encode("group-secret"))
      await gf.close()
      await grpRootCap.close()
      await rootCap.close()

      const sup = new LaneSupervisor({ ownerEpoch: 1 })
      const disp = new VfsKernelDispatcher(engine, sup, {
        maxFusedReadBytes: 256 * 1024,
        maxFramedWriteBytes: 512 * 1024,
      })
      const l1 = sup.admitLane()
      const l2 = sup.admitLane()
      const ch1 = new MessageChannel()
      const ch2 = new MessageChannel()
      const grpCaller = { contextKey: 101, uid: 1000, gid: 1000, groups: [2000], umask: 0o022 }
      const plainCaller = { contextKey: 102, uid: 1000, gid: 1000, groups: [], umask: 0o022 }
      disp.attachLane(l1.view, ch1.port1, { caller: ROOT_CALLER })
      disp.attachLane(l2.view, ch2.port1, { caller: plainCaller })
      const g1 = new VfsGuestClient({
        laneId: l1.view.laneId,
        sab: l1.view.sab,
        doorbellPort: ch1.port2,
        ownerEpoch: l1.ownerEpoch,
        caller: ROOT_CALLER,
      })
      const g2 = new VfsGuestClient({
        laneId: l2.view.laneId,
        sab: l2.view.sab,
        doorbellPort: ch2.port2,
        ownerEpoch: l2.ownerEpoch,
        caller: plainCaller,
      })

      // Credential change while stat is in flight MUST NOT populate cache under new caller,
      // AND kernel setProcessCaller() bumps namespaceEpoch so stale cached entries invalidate even
      // without guest calling setCaller()!
      const pendingStat = g1.stat("/priv/secret.txt")
      g1.setCaller(plainCaller)
      const firstStat = await pendingStat
      expect(firstStat.size).toBe(10n)
      expect(g1.cacheStats.size).toBe(0)
      setProcessCaller(disp, ROOT_CALLER.contextKey, plainCaller)
      await expectErrno(g1.stat("/priv/secret.txt"), Errno.EACCES)

      // Populate cache under root, then demote process ONLY in kernel (no guest setCaller!) -> MUST miss & fail EACCES!
      setProcessCaller(disp, ROOT_CALLER.contextKey, ROOT_CALLER)
      g1.setCaller(ROOT_CALLER)
      expect((await g1.stat("/priv/secret.txt")).size).toBe(10n)
      expect(g1.cacheStats.size).toBe(1)
      setProcessCaller(disp, ROOT_CALLER.contextKey, plainCaller)
      await expectErrno(g1.stat("/priv/secret.txt"), Errno.EACCES)

      // Supplementary groups enforced from kernel-owned process credentials & FDs isolated by lane PID
      setProcessCaller(disp, ROOT_CALLER.contextKey, grpCaller)
      g1.setCaller(grpCaller)
      const grpFd = await g1.open("/group-only.txt", { access: "read" })
      await expectErrno(g2.open("/group-only.txt", { access: "read" }), Errno.EACCES)
      await expectErrno(g2.fstat(grpFd), Errno.EBADF) // lane 2 cannot access lane 1's FD!
      await g1.closeFd(grpFd)

      // Overlapping async call on same lane rejects EBUSY without corrupting active request
      setProcessCaller(disp, ROOT_CALLER.contextKey, ROOT_CALLER)
      g1.setCaller(ROOT_CALLER)
      const active = g1.stat("/group-only.txt")
      await expectErrno(g1.stat("/priv/secret.txt"), Errno.EBUSY)
      expect((await active).size).toBe(12n)

      // Fused readFile validates explicit positive maxBytes & transport ceiling
      await expectErrno(g1.readFile("/group-only.txt", 0), Errno.EINVAL)
      await expectErrno(g1.readFile("/group-only.txt", 512 * 1024), Errno.ERANGE)
      await expectErrno(g1.readFile("/group-only.txt", 4), Errno.ERANGE)

      g1.close()
      g2.close()
      await disp.close()
    }

    // 2. Shared-OFD >64 KiB read contention, concurrent >64 KiB O_APPEND atomicity, and input-frame cancellation
    {
      const engine = new VfsEngine()
      await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
      const sup = new LaneSupervisor({ ownerEpoch: 2 })
      const disp = new VfsKernelDispatcher(engine, sup)
      const l1 = sup.admitLane()
      const l2 = sup.admitLane()
      const ch1 = new MessageChannel()
      const ch2 = new MessageChannel()
      // Both lanes belong to same context (50) sharing the same FD table!
      const context50 = { ...ROOT_CALLER, contextKey: 50 }
      disp.attachLane(l1.view, ch1.port1, { caller: context50 })
      disp.attachLane(l2.view, ch2.port1, { caller: context50 })
      const g1 = new VfsGuestClient({
        laneId: l1.view.laneId,
        sab: l1.view.sab,
        doorbellPort: ch1.port2,
        ownerEpoch: l1.ownerEpoch,
        caller: context50,
      })
      const g2 = new VfsGuestClient({
        laneId: l2.view.laneId,
        sab: l2.view.sab,
        doorbellPort: ch2.port2,
        ownerEpoch: l2.ownerEpoch,
        caller: context50,
      })

      // Shared OFD multi-frame reads: 180 KiB file with distinct first 90 KiB (0x11) and second 90 KiB (0x22)
      const wfd = await g1.open("/shared.bin", {
        access: "readwrite",
        create: true,
        truncate: true,
      })
      const chunk1 = new Uint8Array(90_000).fill(0x11)
      const chunk2 = new Uint8Array(90_000).fill(0x22)
      await g1.writev(wfd, [chunk1, chunk2])
      await g1.seek(wfd, 0n, "set")
      const out1 = new Uint8Array(90_000)
      const out2 = new Uint8Array(90_000)
      const [n1, n2] = await Promise.all([g1.read(wfd, out1), g2.read(wfd, out2)])
      expect(n1).toBe(90_000)
      expect(n2).toBe(90_000)
      // Because OFD cursor is held across all frames of each read, neither slice is mixed!
      const isUniform = (buf: Uint8Array, byte: number) => buf.every((b) => b === byte)
      expect(
        (isUniform(out1, 0x11) && isUniform(out2, 0x22)) ||
          (isUniform(out1, 0x22) && isUniform(out2, 0x11)),
      ).toBe(true)
      await g1.closeFd(wfd)

      // Concurrent >64 KiB O_APPEND writes MUST NOT interleave at the 64 KiB frame boundary!
      const afd1 = await g1.open("/append.bin", { access: "write", create: true, append: true })
      const afd2 = await g2.open("/append.bin", { access: "write", append: true })
      const payA = new Uint8Array(90_000).fill(0x41)
      const payB = new Uint8Array(90_000).fill(0x42)
      await Promise.all([g1.write(afd1, payA), g2.write(afd2, payB)])
      await g1.closeFd(afd1)
      await g2.closeFd(afd2)
      const appended = (await g1.readFile("/append.bin")).bytes
      expect(appended.byteLength).toBe(180_000)
      const firstHalf = appended.subarray(0, 90_000)
      const secondHalf = appended.subarray(90_000, 180_000)
      expect(
        (isUniform(firstHalf, 0x41) && isUniform(secondHalf, 0x42)) ||
          (isUniform(firstHalf, 0x42) && isUniform(secondHalf, 0x41)),
      ).toBe(true)

      // Cancellation preserves truthful accepted prefix contract (§10.2)
      const cfd = await g1.open("/cancel-write.bin", {
        access: "write",
        create: true,
        truncate: true,
      })
      const cancelPromise = g1.write(cfd, new Uint8Array(150_000).fill(0x99))
      g1.requestCancel()
      const cancelOutcome = await cancelPromise.then(
        (n) => ({ ok: true as const, n }),
        (err) => ({ ok: false as const, err }),
      )
      if (cancelOutcome.ok) {
        expect((await g1.stat("/cancel-write.bin")).size).toBe(BigInt(cancelOutcome.n))
      } else {
        expect(cancelOutcome.err).toBeInstanceOf(VfsErrnoError)
        expect((cancelOutcome.err as VfsErrnoError).errno).toBe(Errno.EINTR)
        expect((await g1.stat("/cancel-write.bin")).size).toBe(0n)
      }
      await g1.closeFd(cfd)

      // 5 MiB (> 4 MiB aggregate scratch limit!) regular write streams cleanly in 80 x 64 KiB frames!
      const bigFd = await g1.open("/five-mib.bin", {
        access: "readwrite",
        create: true,
        truncate: true,
      })
      const fiveMiB = new Uint8Array(5 * 1024 * 1024)
      fiveMiB[0] = 0x51
      fiveMiB[fiveMiB.byteLength - 1] = 0x59
      expect(await g1.write(bigFd, fiveMiB)).toBe(fiveMiB.byteLength)
      expect(activeScratchBytes(disp)).toBe(0)
      const checkTail = new Uint8Array(1)
      expect(await g1.read(bigFd, checkTail, BigInt(fiveMiB.byteLength - 1))).toBe(1)
      expect(checkTail[0]).toBe(0x59)
      await g1.closeFd(bigFd)

      // closeProcess(50) fences lanes bound to context 50 immediately -> guest wakes with OWNER_LOST!
      await closeProcess(disp, 50)
      await expect(g1.stat("/five-mib.bin")).rejects.toBeInstanceOf(VfsOwnerLostError)
      expect(openFdCount(disp, 50)).toBe(0)

      g1.close()
      g2.close()
      await disp.close()
    }

    // 3. Independent detachLane, direct close() wake, fatal I/O worker wake, and termination cleanup
    {
      const engine = new VfsEngine()
      await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
      const sup = new LaneSupervisor({ ownerEpoch: 3 })
      const disp = new VfsKernelDispatcher(engine, sup)
      const { guest: g1 } = attachGuest(sup, disp, { ...ROOT_CALLER, contextKey: 10 })
      const { laneId: lane2Id, guest: g2 } = attachGuest(sup, disp, {
        ...ROOT_CALLER,
        contextKey: 20,
      })

      const lk1 = await g1.open("/detach.lock", { access: "readwrite", create: true })
      await g1.flock(lk1, "exclusive")
      const lk2 = await g2.open("/detach.lock", { access: "readwrite" })
      const parked = g2.flock(lk2, "exclusive", false)
      await new Promise((r) => setTimeout(r, 10))
      disp.detachLane(lane2Id)
      await expect(parked).rejects.toBeInstanceOf(VfsOwnerLostError)
      expect((await g1.stat("/detach.lock")).ino).toBeGreaterThan(0n)

      // Fatal I/O worker failure path (§15): fatal storage failure triggers terminateOwner and wakes blocked lanes!
      const ioSup = new LaneSupervisor({ ownerEpoch: 4 })
      const ioDisp = new VfsKernelDispatcher(engine, ioSup)
      const { guest: ioGuest } = attachGuest(ioSup, ioDisp, { ...ROOT_CALLER, contextKey: 30 })
      const ioLockFd = await ioGuest.open("/detach.lock", { access: "readwrite" })
      const ioBlocked = ioGuest.flock(ioLockFd, "exclusive", false)
      await new Promise((r) => setTimeout(r, 10))
      ioSup.terminateOwner("fatal OPFS I/O worker crash")
      await expect(ioBlocked).rejects.toBeInstanceOf(VfsOwnerLostError)
      ioGuest.close()
      await ioDisp.close()

      // Direct dispatcher.close() (without supervisor.terminateOwner) ALSO wakes blocked guests and settles!
      const closeSup = new LaneSupervisor({ ownerEpoch: 5 })
      const closeDisp = new VfsKernelDispatcher(engine, closeSup)
      const { guest: closeGuest } = attachGuest(closeSup, closeDisp, {
        ...ROOT_CALLER,
        contextKey: 40,
      })
      const clFd = await closeGuest.open("/detach.lock", { access: "readwrite" })
      const clBlocked = closeGuest.flock(clFd, "exclusive", false)
      await new Promise((r) => setTimeout(r, 10))
      await closeDisp.close()
      await expect(clBlocked).rejects.toBeInstanceOf(VfsOwnerLostError)
      closeGuest.close()

      sup.terminateOwner("shutdown")
      await new Promise((r) => setTimeout(r, 15))
      expect(openFdCount(disp, 10)).toBe(0)
      expect(openFdCount(disp, 20)).toBe(0)
      g1.close()
      g2.close()
      await disp.close()
    }

    // 4. Partial final tombstone publication (one slot deleted, sibling still deleting) repairs sibling on retry!
    {
      const halfInfo = {
        id: "ws-half-deleted",
        name: "ws-half-deleted",
        backend: "opfs" as const,
        format: "waffle-diskfs-v1" as const,
        retention: "persistent" as const,
        metadata: {},
        metadataVersion: 1,
      }
      const slots: [CatalogRow, CatalogRow] = [
        { state: "active", info: halfInfo },
        { state: "active", info: halfInfo },
      ]
      let head: 0 | 1 = 1
      let failSecondDeleted = true
      let deletedWrites = 0
      const halfOps: WorkspaceRemovalOps = {
        async lockExclusive(_id, onLocked) {
          onLocked?.()
          return async () => {}
        },
        async readDurableEntry() {
          return {
            row: slots[head],
            bothSlotsDeleted: slots[0].state === "deleted" && slots[1].state === "deleted",
          }
        },
        async authorizePhysicalMeta() {
          return async () => {}
        },
        async writeDeleting(_id, authorized) {
          head = head === 0 ? 1 : 0
          slots[head] = { state: "deleting", authorized, info: halfInfo }
        },
        async writeDeleted() {
          deletedWrites++
          if (deletedWrites === 2 && failSecondDeleted) {
            failSecondDeleted = false
            throw new VfsErrnoError(Errno.EIO, "Crash right between first and second deleted slot")
          }
          head = head === 0 ? 1 : 0
          slots[head] = { state: "deleted", info: halfInfo }
        },
        async deleteDraftRow() {},
        async removeVolumeDirectory() {},
      }
      await expectErrno(removeWorkspace("ws-half-deleted", halfOps), Errno.EIO)
      expect(slots.map((s) => s.state).toSorted()).toEqual(["deleted", "deleting"])
      // Retry MUST repair the remaining deleting slot to deleted!
      const res = await removeWorkspace("ws-half-deleted", halfOps)
      expect(res.resumedFromDeleting).toBe(true)
      expect(slots.map((s) => s.state)).toEqual(["deleted", "deleted"])
    }

    // 5. Scoped RuntimeView creation racing shutdown closes root cleanly & rejects duplicate concurrent viewId!
    {
      const viewEng = new VfsEngine()
      const rootMnt = await viewEng.mount({
        at: "/",
        driver: new TmpfsDriver({ budget: viewEng.tmpfsBudget }),
      })
      const sup = new LaneSupervisor({ ownerEpoch: 9 })
      const host = new RuntimeViewHost(viewEng, sup)

      // Concurrent opens with same viewId: second MUST immediately reject EEXIST!
      const p1 = host.openScopedView({
        viewId: "dup-view",
        rootPath: "/",
        readOnly: true,
        caller: ROOT_CALLER,
      })
      const p2 = host.openScopedView({
        viewId: "dup-view",
        rootPath: "/",
        readOnly: true,
        caller: ROOT_CALLER,
      })
      await expectErrno(p2, Errno.EEXIST)
      const { clientPort } = await p1
      clientPort.close()
      await host.revokeView("dup-view")

      // Shutdown racing openScopedView(): MUST reject OWNER_LOST and close opened root so mount unmounts cleanly!
      const raceOpen = host.openScopedView({
        viewId: "race-view",
        rootPath: "/",
        readOnly: true,
        caller: ROOT_CALLER,
      })
      const closeHost = host.close()
      await expect(raceOpen).rejects.toBeInstanceOf(VfsOwnerLostError)
      await closeHost
      // Strict unmount proves zero leaked root handles!
      await viewEng.unmount(rootMnt.id)
    }
  })

  test("atomic staged write publication, exact frame-2 write/read cancel retraction, attachLane credential epoch bump, unmount flush fence, and I/O worker error wiring", async () => {
    // 1. Atomic single-publication regular writes + deterministic frame-2 write cancel + exact read cancel retraction
    {
      const engine = new VfsEngine()
      await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
      const sup = new LaneSupervisor({ ownerEpoch: 12 })
      const disp = new VfsKernelDispatcher(engine, sup)
      const context88 = { ...ROOT_CALLER, contextKey: 88 }
      const { guest: observer } = attachGuest(sup, disp, context88)

      // Attach raw lane on same PID so we control exact frame boundaries without races
      const rawLane = sup.admitLane()
      const rawCh = new MessageChannel()
      disp.attachLane(rawLane.view, rawCh.port1, { caller: context88 })
      const ctrl = rawLane.view.ctrl

      const wfd = await observer.open("/staged-atomic.bin", {
        access: "readwrite",
        create: true,
        truncate: true,
      })
      // Populate observer stat cache while file is 0 bytes
      expect((await observer.stat("/staged-atomic.bin")).size).toBe(0n)

      // Post 150 KiB write frame 1 (64 KiB of 0x77) on raw lane
      rawLane.view.payload.fill(0x77, 0, LANE_PAYLOAD_BYTES)
      postRawRequest(ctrl, rawCh.port2, 1, VfsOpcode.WRITE, wfd, 150_000, LANE_PAYLOAD_BYTES)
      await waitUntil(
        () =>
          Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST &&
          Atomics.load(ctrl, WORD_FRAME_SEQ) === 2,
      )

      // While paused at frame 2, neither live reads nor cached stat may see partial 64 KiB!
      expect((await observer.stat("/staged-atomic.bin")).size).toBe(0n)
      expect((await observer.readFile("/staged-atomic.bin")).bytes.byteLength).toBe(0)

      // Cancel right at frame-2 boundary -> frame 1 accepted prefix (64 KiB) publishes ONCE!
      Atomics.store(ctrl, WORD_CANCEL, 1)
      ringRawDoorbell(ctrl, rawCh.port2)
      await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE)
      expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(0)
      expect(loadI64(ctrl, WORD_RES_LO, WORD_RES_HI)).toBe(BigInt(LANE_PAYLOAD_BYTES))
      expect((await observer.stat("/staged-atomic.bin")).size).toBe(BigInt(LANE_PAYLOAD_BYTES))
      const committed = (await observer.readFile("/staged-atomic.bin")).bytes
      expect(committed.byteLength).toBe(LANE_PAYLOAD_BYTES)
      expect(committed.every((b) => b === 0x77)).toBe(true)
      await observer.closeFd(wfd)

      // Deterministic read cancellation: unACKed frame 1 retracted -> EINTR and cursor stays 0n!
      const rfd = await observer.open("/cancel-read.bin", {
        access: "readwrite",
        create: true,
        truncate: true,
      })
      await observer.write(rfd, new Uint8Array(180_000).fill(0x33))
      await observer.seek(rfd, 0n, "set")

      postRawRequest(ctrl, rawCh.port2, 2, VfsOpcode.READ, rfd, 180_000, 0)
      await waitUntil(
        () =>
          Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST &&
          Atomics.load(ctrl, WORD_FRAME_SEQ) === 1,
      )
      // Cancel BEFORE ACKing frame 1 -> kernel retracts frame 1 via CAS -> EINTR, cursor == 0n!
      Atomics.store(ctrl, WORD_CANCEL, 1)
      ringRawDoorbell(ctrl, rawCh.port2)
      await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE)
      expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(Errno.EINTR)
      expect(await observer.seek(rfd, 0n, "current")).toBe(0n)

      // Second read: ACK frame 1, then cancel BEFORE ACKing frame 2 -> returns exact 64 KiB, cursor == 64 KiB!
      postRawRequest(ctrl, rawCh.port2, 3, VfsOpcode.READ, rfd, 180_000, 0)
      await waitUntil(
        () =>
          Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST &&
          Atomics.load(ctrl, WORD_FRAME_SEQ) === 1,
      )
      Atomics.store(ctrl, WORD_GUEST_FRAME_SEQ, 1)
      expect(
        Atomics.compareExchange(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST, LaneState.IN_PROGRESS),
      ).toBe(LaneState.FRAME_TO_GUEST)
      ringRawDoorbell(ctrl, rawCh.port2)
      await waitUntil(
        () =>
          Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST &&
          Atomics.load(ctrl, WORD_FRAME_SEQ) === 2,
      )
      Atomics.store(ctrl, WORD_CANCEL, 1)
      ringRawDoorbell(ctrl, rawCh.port2)
      await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE)
      expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(0)
      expect(loadI64(ctrl, WORD_RES_LO, WORD_RES_HI)).toBe(BigInt(LANE_PAYLOAD_BYTES))
      expect(await observer.seek(rfd, 0n, "current")).toBe(BigInt(LANE_PAYLOAD_BYTES))

      rawCh.port2.close()
      await observer.closeFd(rfd)
      observer.close()
      await disp.close()
    }

    // 2. Attaching a second lane for an existing PID with changed credentials invalidates cached stats
    {
      const engine = new VfsEngine()
      await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
      const rootCap = await engine.openRoot("/")
      await rootCap.mkdir("priv2", { mode: 0o700 })
      const f = await rootCap.open("priv2/secret.txt", {
        access: "write",
        create: true,
        mode: 0o600,
      })
      await f.write(enc.encode("secret"))
      await f.close()
      await rootCap.close()

      const sup = new LaneSupervisor({ ownerEpoch: 13 })
      const disp = new VfsKernelDispatcher(engine, sup)
      const { laneId: lane1, guest: g1 } = attachGuest(sup, disp, {
        ...ROOT_CALLER,
        contextKey: 77,
      })
      expect((await g1.stat("/priv2/secret.txt")).size).toBe(6n)
      expect(g1.cacheStats.size).toBe(1)

      // A live sibling lane must carry the context's caller; credentials change process-wide.
      const user = { contextKey: 77, uid: 1000, gid: 1000, groups: [], umask: 0o022 }
      try {
        attachGuest(sup, disp, user)
        throw new Error("expected EPERM")
      } catch (err) {
        expect(err).toBeInstanceOf(VfsErrnoError)
        expect((err as VfsErrnoError).errno).toBe(Errno.EPERM)
      }
      expect((await g1.stat("/priv2/secret.txt")).size).toBe(6n)

      // Once the only lane is gone, the next attach may carry new credentials and bumps the epoch.
      disp.detachLane(lane1)
      g1.close()
      const epochBefore = sup.currentNamespaceEpoch
      const { guest: g2 } = attachGuest(sup, disp, user)
      expect(sup.currentNamespaceEpoch).toBeGreaterThan(epochBefore)
      await expectErrno(g2.stat("/priv2/secret.txt"), Errno.EACCES)

      g2.close()
      await disp.close()
    }

    // 3. Strict unmount fences concurrent opens while the driver flushes
    {
      // Strict unmount fences ordinary opens during beforeDriverRelease flush (cannot sneak a live ref!) and reopens on flush error!
      const fenceEngine = new VfsEngine()
      const mnt = await fenceEngine.mount({
        at: "/",
        driver: new TmpfsDriver({ budget: fenceEngine.tmpfsBudget }),
      })
      const r0 = await fenceEngine.openRoot("/")
      const f0 = await r0.open("seed.txt", { access: "write", create: true })
      await f0.close()
      await r0.close()

      let releaseFlushGate!: () => void
      const flushEntered = new Promise<void>((r) => {
        releaseFlushGate = r
      })
      let finishFlush!: () => void
      const flushHold = new Promise<void>((r) => {
        finishFlush = r
      })
      const unmountPromise = fenceEngine.unmount(mnt.id, {
        beforeDriverRelease: async () => {
          releaseFlushGate()
          await flushHold
          throw new VfsErrnoError(Errno.EIO, "Simulated flush abort")
        },
      })
      await flushEntered
      // Ordinary open during unmount flush MUST fail with EBUSY (mount is fenced)!
      await expectErrno(fenceEngine.openPath("/seed.txt", { access: "read" }), Errno.EBUSY)
      finishFlush()
      await expectErrno(unmountPromise, Errno.EIO)
      // After flush failed, mount admission reopened cleanly!
      const reopened = await fenceEngine.openPath("/seed.txt", { access: "read" })
      await reopened.close()
      await fenceEngine.unmount(mnt.id)
    }

    // 4. Concurrent close during staged frame 2, O_TRUNC serialization, and VfsGuestClient read cancel
    {
      const engine = new VfsEngine()
      await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
      const sup = new LaneSupervisor({ ownerEpoch: 15 })
      const disp = new VfsKernelDispatcher(engine, sup)
      const context99 = { ...ROOT_CALLER, contextKey: 99 }
      const { guest: gPeer } = attachGuest(sup, disp, context99)
      const rawLane = sup.admitLane()
      const rawCh = new MessageChannel()
      disp.attachLane(rawLane.view, rawCh.port1, { caller: context99 })
      const ctrl = rawLane.view.ctrl

      // Concurrent close on peer lane while staged write is parked at frame 2 MUST preserve frame 1 prefix (no EBADF!)
      const cfd = await gPeer.open("/close-mid-stage.bin", {
        access: "readwrite",
        create: true,
        truncate: true,
      })
      rawLane.view.payload.fill(0x44, 0, LANE_PAYLOAD_BYTES)
      postRawRequest(ctrl, rawCh.port2, 1, VfsOpcode.WRITE, cfd, 150_000, LANE_PAYLOAD_BYTES)
      await waitUntil(
        () =>
          Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST &&
          Atomics.load(ctrl, WORD_FRAME_SEQ) === 2,
      )
      // Confirm peer's closeFd has removed cfd from proc.fds and parked on OFD inFlightOps BEFORE cancelling rawLane!
      const closePromise = gPeer.closeFd(cfd)
      await waitUntil(() => openFdCount(disp, 99) === 0)
      Atomics.store(ctrl, WORD_CANCEL, 1)
      ringRawDoorbell(ctrl, rawCh.port2)
      await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE)
      await closePromise
      expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(0)
      expect(loadI64(ctrl, WORD_RES_LO, WORD_RES_HI)).toBe(BigInt(LANE_PAYLOAD_BYTES))
      expect((await gPeer.stat("/close-mid-stage.bin")).size).toBe(BigInt(LANE_PAYLOAD_BYTES))

      // Exact full-budget (4 MiB) write stages ALL 64 frames without exposing partial state and publishes ONCE!
      const fullBytes = 4 * 1024 * 1024
      const fullFd = await gPeer.open("/full-4mib.bin", {
        access: "readwrite",
        create: true,
        truncate: true,
      })
      const epochBefore4M = sup.currentNamespaceEpoch
      rawLane.view.payload.fill(0x88, 0, LANE_PAYLOAD_BYTES)
      postRawRequest(ctrl, rawCh.port2, 2, VfsOpcode.WRITE, fullFd, fullBytes, LANE_PAYLOAD_BYTES)
      for (let seq = 2; seq <= fullBytes / LANE_PAYLOAD_BYTES; seq++) {
        await waitUntil(
          () =>
            Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST &&
            Atomics.load(ctrl, WORD_FRAME_SEQ) === seq,
        )
        if (seq === 2 || seq === fullBytes / LANE_PAYLOAD_BYTES) {
          // Even right before the 64th (final) frame, file size is STILL 0 and zero publications occurred!
          expect((await gPeer.stat("/full-4mib.bin")).size).toBe(0n)
          expect(sup.currentNamespaceEpoch).toBe(epochBefore4M)
          expect(activeScratchBytes(disp)).toBe(fullBytes)
        }
        rawLane.view.payload.fill(0x88, 0, LANE_PAYLOAD_BYTES)
        Atomics.store(ctrl, WORD_FRAME_LEN, LANE_PAYLOAD_BYTES)
        Atomics.store(ctrl, WORD_GUEST_FRAME_SEQ, seq)
        Atomics.compareExchange(
          ctrl,
          WORD_STATE,
          LaneState.FRAME_TO_GUEST,
          LaneState.FRAME_FROM_GUEST,
        )
        ringRawDoorbell(ctrl, rawCh.port2)
      }
      await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE)
      expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(0)
      expect(loadI64(ctrl, WORD_RES_LO, WORD_RES_HI)).toBe(BigInt(fullBytes))
      // Exactly ONE publication (namespaceEpoch increments by exactly 1 across all 64 frames!)
      expect(sup.currentNamespaceEpoch).toBe(epochBefore4M + 1)
      expect((await gPeer.stat("/full-4mib.bin")).size).toBe(BigInt(fullBytes))
      expect(activeScratchBytes(disp)).toBe(0)
      const tailByte = new Uint8Array(1)
      expect(await gPeer.read(fullFd, tailByte, BigInt(fullBytes - 1))).toBe(1)
      expect(tailByte[0]).toBe(0x88)
      await gPeer.closeFd(fullFd)

      // O_TRUNC open serializes behind an active multi-frame write (never erases frame 1 mid-write!)
      const tfd = await gPeer.open("/trunc-race.bin", {
        access: "readwrite",
        create: true,
        truncate: true,
      })
      rawLane.view.payload.fill(0x55, 0, LANE_PAYLOAD_BYTES)
      postRawRequest(ctrl, rawCh.port2, 3, VfsOpcode.WRITE, tfd, 130_000, LANE_PAYLOAD_BYTES)
      await waitUntil(
        () =>
          Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST &&
          Atomics.load(ctrl, WORD_FRAME_SEQ) === 2,
      )
      // Launch concurrent O_TRUNC open while write is parked between frames -> must wait until write completes!
      let truncDone = false
      const truncOpen = engine
        .openPath("/trunc-race.bin", { access: "write", truncate: true })
        .then((f) => {
          truncDone = true
          return f
        })
      await new Promise((r) => setTimeout(r, 15))
      expect(truncDone).toBe(false)
      // Deliver frame 2 so write completes, then O_TRUNC runs cleanly after it -> final size 0n!
      rawLane.view.payload.fill(0x55, 0, 130_000 - LANE_PAYLOAD_BYTES)
      Atomics.store(ctrl, WORD_FRAME_LEN, 130_000 - LANE_PAYLOAD_BYTES)
      Atomics.store(ctrl, WORD_GUEST_FRAME_SEQ, 2)
      Atomics.compareExchange(
        ctrl,
        WORD_STATE,
        LaneState.FRAME_TO_GUEST,
        LaneState.FRAME_FROM_GUEST,
      )
      ringRawDoorbell(ctrl, rawCh.port2)
      await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE)
      expect(loadI64(ctrl, WORD_RES_LO, WORD_RES_HI)).toBe(130_000n)
      const tfOpened = await truncOpen
      await tfOpened.close()
      expect((await gPeer.stat("/trunc-race.bin")).size).toBe(0n)
      await gPeer.closeFd(tfd)

      // VfsGuestClient multi-frame read cancel gated deterministically right after frame 1 ACK -> STRICT 64 KiB prefix == OFD cursor!
      const cancelLane = sup.admitLane()
      const cancelCh = new MessageChannel()
      let cancelArmed = false
      cancelCh.port1.addEventListener("message", () => {
        if (!cancelArmed || Atomics.load(cancelLane.view.ctrl, WORD_GUEST_FRAME_SEQ) !== 1) return
        cancelArmed = false
        Atomics.store(cancelLane.view.ctrl, WORD_CANCEL, 1)
      })
      disp.attachLane(cancelLane.view, cancelCh.port1, { caller: context99 })
      const gCancel = new VfsGuestClient({
        laneId: cancelLane.view.laneId,
        sab: cancelLane.view.sab,
        doorbellPort: cancelCh.port2,
        ownerEpoch: cancelLane.ownerEpoch,
        caller: context99,
      })
      const grFd = await gCancel.open("/guest-cancel-read.bin", {
        access: "readwrite",
        create: true,
        truncate: true,
      })
      const readTotal = 256 * 1024
      await gCancel.write(grFd, new Uint8Array(readTotal).fill(0x66))
      await gCancel.seek(grFd, 0n, "set")
      const dst = new Uint8Array(readTotal)
      cancelArmed = true
      const got = await gCancel.read(grFd, dst)
      // Must return strict frame-1 prefix (65,536 < 262,144) matching OFD cursor to the exact byte!
      expect(got).toBe(LANE_PAYLOAD_BYTES)
      expect(got).toBeLessThan(readTotal)
      expect(await gCancel.seek(grFd, 0n, "current")).toBe(BigInt(LANE_PAYLOAD_BYTES))
      expect(dst[0]).toBe(0x66)
      expect(dst[LANE_PAYLOAD_BYTES - 1]).toBe(0x66)
      expect(dst[LANE_PAYLOAD_BYTES]).toBe(0)
      await gCancel.closeFd(grFd)
      gCancel.close()

      rawCh.port2.close()
      gPeer.close()
      await disp.close()
    }

    // 5. Independent fatal I/O worker error event wired to supervisor.terminateOwner wakes blocked guest
    {
      const engine = new VfsEngine()
      await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
      const sup = new LaneSupervisor({ ownerEpoch: 14 })
      const disp = new VfsKernelDispatcher(engine, sup)
      const { guest: holder } = attachGuest(sup, disp, { ...ROOT_CALLER, contextKey: 1 })
      const { guest: blocked } = attachGuest(sup, disp, { ...ROOT_CALLER, contextKey: 2 })

      // Simulate dedicated I/O worker error event hook
      const ioWorkerTarget = new EventTarget()
      ioWorkerTarget.addEventListener("error", () => {
        sup.terminateOwner("I/O worker uncaught error")
      })

      const fd1 = await holder.open("/io-crash.lock", { access: "readwrite", create: true })
      await holder.flock(fd1, "exclusive")
      const fd2 = await blocked.open("/io-crash.lock", { access: "readwrite" })
      const pendingLock = blocked.flock(fd2, "exclusive", false)
      await new Promise((r) => setTimeout(r, 10))
      ioWorkerTarget.dispatchEvent(new Event("error"))
      await expect(pendingLock).rejects.toBeInstanceOf(VfsOwnerLostError)

      holder.close()
      blocked.close()
      await disp.close()
    }
  })
})

class DiagnosticDriver extends TmpfsDriver {
  attempts = 0
  pause = false
  readonly waiting = Promise.withResolvers<void>()
  readonly resume = Promise.withResolvers<void>()
  override async apply(...args: Parameters<TmpfsDriver["apply"]>) {
    if (args[1].kind !== MutationKind.WRITE) return super.apply(...args)
    if (!this.pause) {
      this.attempts++
      return super.apply(...args)
    }
    this.pause = false
    this.waiting.resolve()
    await this.resume.promise
    return super.apply(...args)
  }
}
interface DiagnosticLane {
  ctrl: Int32Array
  guest: VfsGuestClient
  peer: VfsGuestClient
  driver: DiagnosticDriver
  raw: ReturnType<LaneSupervisor["admitLane"]>
  disp: VfsKernelDispatcher
  fd: number
  publish(inc: number, total: number): void
  finishFrame(): void
}
async function withDiagnosticLane(run: (lane: DiagnosticLane) => Promise<void>) {
  const engine = new VfsEngine()
  const driver = new DiagnosticDriver({ budget: engine.tmpfsBudget })
  const mount = await engine.mount({
    at: "/",
    driver,
  })
  const sup = new LaneSupervisor({ ownerEpoch: 7 })
  const disp = new VfsKernelDispatcher(engine, sup, { maxFramedWriteBytes: LANE_PAYLOAD_BYTES })
  const { guest, laneId } = attachGuest(sup, disp, ROOT_CALLER)
  const peer = attachGuest(sup, disp, ROOT_CALLER)
  const raw = sup.admitLane()
  const ch = new MessageChannel()
  disp.attachLane(raw.view, ch.port1, { caller: ROOT_CALLER })
  const { ctrl, payload } = raw.view
  try {
    const fd = await guest.open("/diagnostic", { access: "readwrite", create: true, minFd: 4 })
    await guest.dup2(fd, 2)
    const publish = (inc: number, total: number) => {
      payload[0] = 65
      writeRequestHeader(
        ctrl,
        inc,
        VfsOpcode.WRITE,
        WriteFlag.DIAGNOSTIC,
        2n,
        0n,
        BigInt(total),
        1,
        0,
        [{ fd: 2, right: RIGHT_FD_WRITE, anyOf: false }],
      )
      ringRawDoorbell(ctrl, ch.port2)
    }

    const finishFrame = () => {
      payload[0] = 66
      Atomics.store(ctrl, WORD_FRAME_LEN, 1)
      Atomics.store(ctrl, WORD_GUEST_FRAME_SEQ, 2)
      Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_FROM_GUEST)
      ringRawDoorbell(ctrl, ch.port2)
    }
    await run({ peer: peer.guest, publish, ctrl, guest, disp, raw, driver, fd, finishFrame })
  } finally {
    driver.resume.resolve()
    peer.guest.close()
    disp.detachLane(peer.laneId)
    ch.port2.close()
    guest.close()
    disp.detachLane(raw.view.laneId)
    disp.detachLane(laneId)
    await closeProcess(disp, ROOT_CALLER.contextKey)
    await engine.unmount(mount.id)
  }
}
test("a diagnostic must reserve the entire prefix before it can mutate, and detach settles its staging", () =>
  withDiagnosticLane(async ({ publish, ctrl, guest, disp, raw }) => {
    publish(1, LANE_PAYLOAD_BYTES + 1)
    await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE)
    expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(Errno.EAGAIN)
    expect(Atomics.load(ctrl, WORD_REPLY_FLAGS)).toBe(ReplyFlagBit.WRITE_REFUSED)
    expect((await guest.stat("/diagnostic")).size).toBe(0n)
    expect(activeScratchBytes(disp)).toBe(0)
    publish(2, LANE_PAYLOAD_BYTES)
    await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST)
    expect(activeScratchBytes(disp)).toBe(LANE_PAYLOAD_BYTES)
    await disp.detachLaneSettled(raw.view.laneId)
    expect(activeScratchBytes(disp)).toBe(0)
    expect((await guest.stat("/diagnostic")).size).toBe(0n)
  }))

async function narrowDiagnostic(lane: DiagnosticLane, queued: boolean) {
  const { driver, ctrl, publish, guest, fd, finishFrame } = lane
  const other = await guest.open("/other", { access: "readwrite", create: true })
  publish(1, 2)
  await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.FRAME_TO_GUEST)
  let write: Promise<number> | undefined
  if (queued) {
    driver.pause = true

    const file = await lane.guest.stat("/other")
    expect(file.size).toBe(0n)
    write = lane.peer.write(other, Uint8Array.of(7))
    await driver.waiting.promise
    finishFrame()
    await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.IN_PROGRESS)
    await flushPortTurn()
  }
  const denied = await guest.invokeAsync(VfsOpcode.NARROW_GRANT, 0, 2n, 0n, 0n)
  expect(denied.errno).toBe(0)
  if (!queued) finishFrame()
  driver.resume.resolve()
  await write
  await waitUntil(() => Atomics.load(ctrl, WORD_STATE) === LaneState.DONE)
  expect(driver.attempts).toBe(0)
  expect(Atomics.load(ctrl, WORD_ERRNO)).toBe(Errno.ENOTCAPABLE)
  expect((await guest.stat("/diagnostic")).size).toBe(0n)
  expect(await guest.seek(fd, 0n, "current")).toBe(0n)
}
for (const queued of [false, true]) {
  test("staged diagnostic rechecks the borrowed grant at mutation, queued=" + queued, () =>
    withDiagnosticLane((lane) => narrowDiagnostic(lane, queued)),
  )
}
