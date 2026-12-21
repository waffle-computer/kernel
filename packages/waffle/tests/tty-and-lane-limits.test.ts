import { afterEach, describe, expect, test } from "bun:test"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { CommandScopes } from "../browser/process-broker/command-scopes.js"
import { ENOENT, ENOSPC } from "../core/control/errno.js"
import {
  DEFAULT_BOUNDED_PTY_CAPACITY,
  DEFAULT_COMMAND_PTY_CAPACITY,
  DEFAULT_ROOT_PTY_CAPACITY,
  MAX_PTYS_HARD,
  checkedTtyTableWords,
  ttyConsoleOffset,
  ttyGroupOffset,
  ttyTableBytes,
  ttyTableCapacity,
} from "../core/tty-table-boot.js"
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { ProcessTable } from "../proc/table.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ByteRing, EMPTY_BYTES } from "../proc/tty/byte-ring.js"
import { type TtyCaller } from "../proc/tty/caller.js"
import { TtyController, type TtyControllerHost } from "../proc/tty/controller.js"
import { TtyDiscipline, type TtyReadOutcome } from "../proc/tty/discipline.js"
import { workerProcessTtyTable } from "../proc/tty/client.js"
import {
  MAX_TTY_GENERATION,
  TTY_MASTER_INGRESS_CAP,
  TTY_OUTPUT_CAP,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TermiosOFlag,
  TtyFlushSelector,
  TtyIoctl,
  TtyOpenFlag,
  TtyRole,
  TtyTableView,
  TtyTableWriter,
  allocateTtyTable,
  createDefaultTermios,
  ttyEpollState,
} from "../proc/tty/table.js"
import { CommandPrograms, ProcessError } from "../proc/types.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { DevfsDriver } from "../vfs/devfs.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { OfdResourceKind } from "../vfs/kernel/ofd-resource-kind.js"
import { descriptorLinkText } from "../vfs/kernel/proc-link-text.js"
import { VfsEventNotifyManager } from "../vfs/transport/event-notify.js"
import { GuestEventNotify } from "../vfs/transport/guest-client-events.js"
import {
  DEFAULT_BOUNDED_ADMITTED_LANES,
  DEFAULT_DESKTOP_ADMITTED_LANES,
  LANE_TOTAL_BYTES,
  LaneSupervisor,
  MAX_ADMITTED_LANES,
  MAX_ADMITTED_LANES_HARD,
  VfsKernelDispatcher,
  WORD_OWNER_EPOCH,
  eventNotifyBytes,
  eventNotifyCapacity,
} from "../vfs/transport/index.js"
import { EVENT_NOTIFY_SLOT_UNASSIGNED } from "../vfs/transport/lane-layout.js"
import { type CallerContext, type DirectoryCursor } from "../vfs/types.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { noRootRecord } from "./fixtures/unused-process-filesystem.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const TEST_CALLER: CallerContext = { contextKey: 1, uid: 1000, gid: 1000, umask: 0o022 }
const TTY_ENTRY_STRIDE_BYTES = 104
const TTY_CONSOLE_WORD_BYTES = 8
const RING_MIN_BACKING_BYTES = 4_096

function makeTtyCaller(overrides: Partial<TtyCaller> = {}): TtyCaller {
  return {
    imageKey: 1,
    holder: 1,
    pid: 100,
    logicalPid: 100,
    pgid: 100,
    sid: 100,
    uid: 1000,
    gid: 1000,
    ...overrides,
  }
}

function makeTtyHost(initialGeneration?: number): TtyControllerHost {
  return {
    signalGroup() {},
    signalSessionLeader() {},
    hasLiveGroupInSession: () => true,
    isSigttouIgnoredOrBlocked: () => false,
    ...(initialGeneration !== undefined ? { initialGeneration } : {}),
  }
}

function expectReadBytes(outcome: TtyReadOutcome): Uint8Array {
  expect(outcome.kind).toBe("data")
  if (outcome.kind !== "data") throw new Error(`expected data read outcome, got ${outcome.kind}`)
  return outcome.bytes
}

function captureProcessErrno(fn: () => void): number {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ProcessError)
    return (error as ProcessError).errno
  }
  throw new Error("expected ProcessError")
}

function captureVfsErrno(fn: () => void): number {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(VfsErrnoError)
    return (error as VfsErrnoError).errno
  }
  throw new Error("expected VfsErrnoError")
}

async function readAllDevPtsEntries(devfs: DevfsDriver, pageLimit: number): Promise<string[]> {
  const rootLookup = await devfs.lookup(TEST_CALLER, devfs.rootInode, encoder.encode("pts"))
  expect(rootLookup).toBeDefined()
  const ptsIno = rootLookup!.inode.ino
  const names: string[] = []
  let cursor: DirectoryCursor = {}
  for (;;) {
    const page = await devfs.readDirectory(TEST_CALLER, ptsIno, cursor, pageLimit)
    for (const entry of page.entries) names.push(decoder.decode(entry.name))
    if (page.done) break
    expect(page.nextCursor).toBeDefined()
    cursor = page.nextCursor!
  }
  devfs.closeDirectoryCursor(cursor)
  return names
}

async function verifyFullPtyTable(
  capacity: number,
  sampledSlots: readonly number[],
): Promise<void> {
  const tableBuf = allocateTtyTable(undefined, capacity)
  expect(tableBuf.byteLength).toBe(ttyTableBytes(capacity))
  expect(ttyTableCapacity(tableBuf)).toBe(capacity)

  const controller = new TtyController(tableBuf)
  const devfs = new DevfsDriver({ ttyTable: tableBuf, bootTimeNs: 1_000n })
  const view = new TtyTableView(tableBuf)
  expect(controller.capacity).toBe(capacity)
  expect(view.capacity).toBe(capacity)

  const caller = makeTtyCaller()
  const masters: ReturnType<TtyController["openPtmx"]>[] = []
  try {
    // Slot 0 is the boot console opened via openHostMaster(80, 24, { console: true }).
    const consoleMaster = controller.openHostMaster(80, 24, {
      console: true,
      owner: { uid: caller.uid, gid: caller.gid },
    })
    expect(consoleMaster.slot).toBe(0)
    expect(consoleMaster.generation).toBe(1)
    masters.push(consoleMaster)

    for (let slot = 1; slot < capacity; slot++) {
      const opened = controller.openPtmx(caller, 0)
      expect(opened.slot).toBe(slot)
      expect(opened.generation).toBe(1)
      controller.ioctl(caller, opened.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      masters.push(opened)
    }

    // Overflow at capacity fails with -ENOSPC.
    expect(captureProcessErrno(() => controller.openPtmx(caller, 0))).toBe(ENOSPC)
    expect(controller.liveCount).toBe(capacity)
    expect(view.consoleIdentity()).toEqual({ slot: 0, generation: 1 })

    const ptsDir = (await devfs.lookup(TEST_CALLER, devfs.rootInode, encoder.encode("pts")))!.inode
      .ino

    // Verify lookup, stat (getattr), openSlaveBySlot, ttyEpollState, and /proc/<pid>/fd/* link text.
    for (const slot of sampledSlots) {
      const master = masters[slot]!
      const lookedUp = await devfs.lookup(TEST_CALLER, ptsDir, encoder.encode(String(slot)))
      expect(lookedUp).toBeDefined()
      expect(lookedUp!.inode.deviceId).toBe(`pts:${slot}:1`)
      const stat = await devfs.getattr(TEST_CALLER, lookedUp!.inode.ino)
      expect(stat.ino).toBe(lookedUp!.inode.ino)
      expect(stat.deviceId).toBe(`pts:${slot}:1`)

      const slave = controller.openSlaveBySlot(caller, slot, master.generation, TtyOpenFlag.NOCTTY)
      expect(slave.slot).toBe(slot)
      expect(slave.role).toBe(TtyRole.SLAVE)

      const epoll = ttyEpollState(view, slave.endpointId, TtyRole.SLAVE)
      expect(epoll.inSeq).toBeGreaterThanOrEqual(0)

      const linkBytes = await descriptorLinkText(
        {
          kind: OfdResourceKind.TTY,
          endpointId: slave.endpointId,
          role: TtyRole.SLAVE,
          viaCtty: false,
        },
        {
          openFilePath: async () => undefined,
          memfdName: () => undefined,
          ttyTable: view,
        },
      )
      expect(decoder.decode(linkBytes)).toBe(`/dev/pts/${slot}`)
    }

    // Reject out-of-range slot names in devfs lookup.
    expect(
      await devfs.lookup(TEST_CALLER, ptsDir, encoder.encode(String(capacity))),
    ).toBeUndefined()

    // Readdir cursor resumption across >100 entries in small pages preserves exact byte order.
    const listed = await readAllDevPtsEntries(devfs, 23)
    const expected = Array.from({ length: capacity }, (_, index) => String(index)).toSorted()
    expected.push("ptmx")
    expect(listed).toEqual(expected)
  } finally {
    controller.dispose()
    await devfs.release()
  }
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe("Slice B1: self-describing fixed TtyTable & >99 devfs/proc support", () => {
  test("bounded (128) and desktop (256) PTY tables support 0..N-1 with console at 0, >99 devfs, /proc links, and ENOSPC overflow", async () => {
    expect(DEFAULT_COMMAND_PTY_CAPACITY).toBe(64)
    expect(DEFAULT_BOUNDED_PTY_CAPACITY).toBe(128)
    expect(DEFAULT_ROOT_PTY_CAPACITY).toBe(256)
    expect(MAX_PTYS_HARD).toBe(1_024)
    expect(ttyTableBytes(DEFAULT_COMMAND_PTY_CAPACITY)).toBe(6_664)
    expect(ttyTableBytes(DEFAULT_BOUNDED_PTY_CAPACITY)).toBe(13_320)
    expect(ttyTableBytes(DEFAULT_ROOT_PTY_CAPACITY)).toBe(26_632)
    expect(ttyGroupOffset(128)).toBe(128 * 96)
    expect(ttyConsoleOffset(128)).toBe(128 * TTY_ENTRY_STRIDE_BYTES)

    await verifyFullPtyTable(DEFAULT_BOUNDED_PTY_CAPACITY, [0, 99, 100, 127])
    await verifyFullPtyTable(DEFAULT_ROOT_PTY_CAPACITY, [0, 99, 100, 255])
  })

  test("root adoption sizes TtyTable by runtime budget (128 bounded, 256 desktop) while command scopes keep 64", async () => {
    const makeBroker = (bounded: boolean) => {
      const platform = bounded
        ? declareSharedMemoryPlatform({
            kind: "bounded",
            budgetBytes: bytes(256 * 1024 * 1024),
            counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
          })
        : declareSharedMemoryPlatform({ kind: "unbounded" })
      const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
      const identities = new ProcessIdentityAllocator()
      const broker = new BrowserProcessBroker({
        reservations,
        identities,
        table: new ProcessTable(identities),
        registry: new ExecutableRegistry(),
        filesystem: {
          serveKernelEndpoints: () => Promise.resolve(),
          initProcessCwd: noRootRecord,
          connect() {
            throw new Error("unused")
          },
          revoke() {},
          reap() {},
          async quiesce() {},
        },
        launch() {
          throw new Error("unused")
        },
      })
      cleanups.push(async () => {
        await broker.dispose()
        reservations.dispose()
      })
      const root = createWorkerProcessTransport({
        pid: identities.pid(),
        job: identities.job(),
        identity: identities.buffer,
      })
      root.data = { filesystem: createTestVfsIdentity() }
      return { broker, reservations, identities, root }
    }

    const bounded = makeBroker(true)
    await bounded.broker.adoptRuntimeRoot(bounded.root, { memory: [], stop() {} })
    const boundedTty = (bounded.root.data as { ttyTable: { buffer: SharedArrayBuffer } }).ttyTable
      .buffer
    expect(ttyTableCapacity(boundedTty)).toBe(DEFAULT_BOUNDED_PTY_CAPACITY)

    const desktop = makeBroker(false)
    await desktop.broker.adoptRuntimeRoot(desktop.root, { memory: [], stop() {} })
    const desktopTty = (desktop.root.data as { ttyTable: { buffer: SharedArrayBuffer } }).ttyTable
      .buffer
    expect(ttyTableCapacity(desktopTty)).toBe(DEFAULT_ROOT_PTY_CAPACITY)

    const scopes = new CommandScopes()
    const cmdRoot = createWorkerProcessTransport({
      pid: desktop.identities.pid(),
      job: desktop.identities.job(),
      identity: desktop.identities.buffer,
    })
    scopes.register(cmdRoot, { filesystem: createTestVfsIdentity() }, CommandPrograms.GUEST, {
      reservations: desktop.reservations,
    })
    const cmdTty = (cmdRoot.data as { ttyTable: { buffer: SharedArrayBuffer } }).ttyTable.buffer
    expect(ttyTableCapacity(cmdTty)).toBe(DEFAULT_COMMAND_PTY_CAPACITY)
    scopes.clear()
  })

  test("rejects growable TtyTable SABs (even matching fixed sizes), malformed lengths, and invalid capacities", () => {
    const growableLarger = new SharedArrayBuffer(ttyTableBytes(64), {
      maxByteLength: ttyTableBytes(128),
    })
    const growableSame = new SharedArrayBuffer(ttyTableBytes(64), {
      maxByteLength: ttyTableBytes(64),
    })
    const malformed = [
      null,
      undefined,
      new ArrayBuffer(ttyTableBytes(64)),
      new SharedArrayBuffer(0),
      new SharedArrayBuffer(TTY_CONSOLE_WORD_BYTES),
      new SharedArrayBuffer(ttyTableBytes(1) - 1),
      new SharedArrayBuffer(ttyTableBytes(64) + 4),
      new SharedArrayBuffer(ttyTableBytes(MAX_PTYS_HARD) + TTY_ENTRY_STRIDE_BYTES),
      growableLarger,
      growableSame,
    ]

    for (const candidate of malformed) {
      expect(() => ttyTableCapacity(candidate)).toThrow(TypeError)
      expect(() => checkedTtyTableWords(candidate)).toThrow(TypeError)
      expect(() => new TtyTableView(candidate as SharedArrayBuffer)).toThrow(TypeError)
      expect(() => new TtyTableWriter(candidate as SharedArrayBuffer)).toThrow(TypeError)
    }

    for (const badCap of [0, -1, 1.5, Number.NaN, MAX_PTYS_HARD + 1]) {
      expect(() => ttyTableBytes(badCap)).toThrow(RangeError)
      expect(() => ttyGroupOffset(badCap)).toThrow(RangeError)
      expect(() => ttyConsoleOffset(badCap)).toThrow(RangeError)
    }

    const identities = new ProcessIdentityAllocator()
    const transport = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
    })
    transport.data = { ttyTable: { buffer: growableLarger } }
    expect(() => workerProcessTtyTable(transport)).toThrow(TypeError)
    transport.data = { ttyTable: { buffer: new SharedArrayBuffer(ttyTableBytes(64) + 4) } }
    expect(() => workerProcessTtyTable(transport)).toThrow(TypeError)
  })

  test("TtyController handles empty-array slot 0 allocation, non-zero initialGeneration, MAX_TTY_GENERATION refusal, partial capacities, high-slot reuse, and stale inodes", async () => {
    // 1. Fresh empty-array slot 0 allocation + non-zero initialGeneration.
    const genTable = allocateTtyTable(undefined, 8)
    const genCtrl = new TtyController(genTable, makeTtyHost(41))
    const caller = makeTtyCaller()
    const first = genCtrl.openPtmx(caller, 0)
    const second = genCtrl.openPtmx(caller, 0)
    expect(first.slot).toBe(0)
    expect(first.generation).toBe(42)
    expect(second.slot).toBe(1)
    expect(second.generation).toBe(42)
    genCtrl.dispose()

    // 2. initialGeneration === MAX_TTY_GENERATION rejects even slot 0 with -ENOSPC.
    const maxedCtrl = new TtyController(
      allocateTtyTable(undefined, 8),
      makeTtyHost(MAX_TTY_GENERATION),
    )
    expect(captureProcessErrno(() => maxedCtrl.openPtmx(caller, 0))).toBe(ENOSPC)
    expect(maxedCtrl.liveCount).toBe(0)
    maxedCtrl.dispose()

    // 3. Partial capacity (100), high-slot reuse (>= 64 and >= 99), invalid names, and stale inode rejection.
    const partialCap = 100
    const partialTable = allocateTtyTable(undefined, partialCap)
    const ctrl = new TtyController(partialTable)
    const devfs = new DevfsDriver({ ttyTable: partialTable, bootTimeNs: 2_000n })
    cleanups.push(() => {
      ctrl.dispose()
      return devfs.release()
    })

    const opened: ReturnType<TtyController["openPtmx"]>[] = []
    for (let i = 0; i < partialCap; i++) {
      const m = ctrl.openPtmx(caller, 0)
      ctrl.ioctl(caller, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      opened.push(m)
    }
    expect(captureProcessErrno(() => ctrl.openPtmx(caller, 0))).toBe(ENOSPC)

    // Controlling TTY attach succeeds on slot 99 and rejects out-of-range slot 100.
    expect(ctrl.attachSessionControllingTty(99, opened[99]!.generation, 500)).toBe(true)
    expect(ctrl.attachSessionControllingTty(100, 1, 501)).toBe(false)

    const ptsDir = (await devfs.lookup(TEST_CALLER, devfs.rootInode, encoder.encode("pts")))!.inode
      .ino
    // Leading zeros, non-digits, and out-of-capacity indices are rejected.
    for (const invalid of ["", "00", "01", "099", "-1", "abc", "100", "1024"]) {
      expect(await devfs.lookup(TEST_CALLER, ptsDir, encoder.encode(invalid))).toBeUndefined()
    }
    // Synthetic inode for slot >= view.capacity (but < MAX_PTYS_HARD) returns ENOENT, not RangeError.
    const outOfCapIno = (1n << 32n) | BigInt(partialCap)
    await expect(devfs.getattr(TEST_CALLER, outOfCapIno)).rejects.toMatchObject({
      errno: Errno.ENOENT,
    })

    // Record gen-1 inodes on slots 70 and 99, release both, and verify reuse + stale inode rejection.
    const gen1Slot70 = (await devfs.lookup(TEST_CALLER, ptsDir, encoder.encode("70")))!.inode.ino
    const gen1Slot99 = (await devfs.lookup(TEST_CALLER, ptsDir, encoder.encode("99")))!.inode.ino
    ctrl.closeHold(caller.holder, opened[70]!.endpointId)
    ctrl.closeHold(caller.holder, opened[99]!.endpointId)

    const reused70 = ctrl.openPtmx(caller, 0)
    const reused99 = ctrl.openPtmx(caller, 0)
    expect(reused70.slot).toBe(70)
    expect(reused70.generation).toBe(2)
    expect(reused99.slot).toBe(99)
    expect(reused99.generation).toBe(2)

    await expect(devfs.getattr(TEST_CALLER, gen1Slot70)).rejects.toMatchObject({
      errno: Errno.ENOENT,
    })
    await expect(devfs.getattr(TEST_CALLER, gen1Slot99)).rejects.toMatchObject({
      errno: Errno.ENOENT,
    })
    expect(captureProcessErrno(() => ctrl.openSlaveBySlot(caller, 99, 1, TtyOpenFlag.NOCTTY))).toBe(
      ENOENT,
    )
    const fresh99 = await devfs.lookup(TEST_CALLER, ptsDir, encoder.encode("99"))
    expect(fresh99?.inode.deviceId).toBe("pts:99:2")
  })
})

describe("Slice B1: decoupled VFS lanes & VfsEventNotify capacity derivation", () => {
  test("rejects growable and malformed VfsEventNotify SABs across helpers, manager, guest client, and dispatcher", () => {
    expect(DEFAULT_BOUNDED_ADMITTED_LANES).toBe(256)
    expect(DEFAULT_DESKTOP_ADMITTED_LANES).toBe(512)
    expect(MAX_ADMITTED_LANES).toBe(512)
    expect(MAX_ADMITTED_LANES_HARD).toBe(1_024)
    expect(eventNotifyBytes(256)).toBe(1_024)
    expect(eventNotifyBytes(512)).toBe(2_048)
    expect(eventNotifyBytes(1_024)).toBe(4_096)

    const growableLarger = new SharedArrayBuffer(eventNotifyBytes(256), {
      maxByteLength: eventNotifyBytes(512),
    })
    const growableSame = new SharedArrayBuffer(eventNotifyBytes(256), {
      maxByteLength: eventNotifyBytes(256),
    })
    const invalidBuffers = [
      null,
      new ArrayBuffer(eventNotifyBytes(64)),
      new SharedArrayBuffer(0),
      new SharedArrayBuffer(3),
      new SharedArrayBuffer(eventNotifyBytes(10) + 2),
      new SharedArrayBuffer(eventNotifyBytes(MAX_ADMITTED_LANES_HARD) + 4),
      growableLarger,
      growableSame,
    ]

    for (const candidate of invalidBuffers) {
      expect(captureVfsErrno(() => eventNotifyCapacity(candidate))).toBe(Errno.EINVAL)
      expect(
        captureVfsErrno(
          () =>
            new VfsEventNotifyManager(candidate as SharedArrayBuffer, () => undefined, undefined),
        ),
      ).toBe(Errno.EINVAL)
      expect(
        captureVfsErrno(
          () => new GuestEventNotify(candidate as SharedArrayBuffer, EVENT_NOTIFY_SLOT_UNASSIGNED),
        ),
      ).toBe(Errno.EINVAL)
    }

    for (const badLimit of [0, -1, 1.5, MAX_ADMITTED_LANES_HARD + 1]) {
      expect(captureVfsErrno(() => eventNotifyBytes(badLimit))).toBe(Errno.EINVAL)
      expect(captureVfsErrno(() => new LaneSupervisor({ maxLanes: badLimit }))).toBe(Errno.EINVAL)
    }
  })

  test("VfsEventNotifyManager watermark, GuestEventNotify bounds, and LaneSupervisor.setMaxLanes handle partial and >94/>=128 capacities", () => {
    const partialCap = 100
    const partialSab = new SharedArrayBuffer(eventNotifyBytes(partialCap))
    const manager = new VfsEventNotifyManager(partialSab, () => undefined, undefined)
    expect(manager.capacity).toBe(partialCap)

    for (let i = 0; i < partialCap; i++) {
      expect(manager.allocateSlot()).toBe(i)
    }
    expect(captureVfsErrno(() => manager.allocateSlot())).toBe(Errno.EAGAIN)
    manager.returnSlot(95)
    manager.returnSlot(12)
    expect(manager.allocateSlot()).toBe(12)
    expect(manager.allocateSlot()).toBe(95)
    expect(captureVfsErrno(() => manager.allocateSlot())).toBe(Errno.EAGAIN)
    expect(
      captureVfsErrno(() => manager.setSab(new SharedArrayBuffer(eventNotifyBytes(128)))),
    ).toBe(Errno.EBUSY)

    // GuestEventNotify bounds against sab.byteLength / 4 (allows slot >= 94, rejects >= capacity).
    const sab256 = new SharedArrayBuffer(eventNotifyBytes(256))
    const highGuest = new GuestEventNotify(sab256, EVENT_NOTIFY_SLOT_UNASSIGNED)
    const word = highGuest.word(() => 150)
    expect(word).toBeDefined()
    expect(word!.byteOffset).toBe(150 * Int32Array.BYTES_PER_ELEMENT)
    const outOfRangeGuest = new GuestEventNotify(sab256, EVENT_NOTIFY_SLOT_UNASSIGNED)
    expect(outOfRangeGuest.word(() => 256)).toBeUndefined()

    // LaneSupervisor.setMaxLanes validates range and refuses shrinking below active guest lanes.
    const supervisor = new LaneSupervisor({ maxLanes: 128 })
    const admitted = Array.from({ length: 10 }, () => supervisor.admitLane())
    const authSab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
    supervisor.registerAuthorityLane(9_999, authSab)
    expect(captureVfsErrno(() => supervisor.setMaxLanes(9))).toBe(Errno.EBUSY)
    supervisor.setMaxLanes(10)
    expect(supervisor.maxLanes).toBe(10)
    supervisor.setMaxLanes(MAX_ADMITTED_LANES_HARD)
    expect(supervisor.maxLanes).toBe(MAX_ADMITTED_LANES_HARD)
    for (const lane of admitted) supervisor.releaseLane(lane.view.laneId)
  })

  test("VfsKernelWorkerHost derives supervisor and eventNotify capacity from config.eventNotify across 100 and 150 lanes", async () => {
    for (const laneCap of [100, 150]) {
      const host = new VfsKernelWorkerHost()
      const ports: MessagePort[] = []
      cleanups.push(async () => {
        for (const port of ports) port.close()
        await host.dispose()
      })

      const makeGuestLane = (laneId: number) => {
        const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
        Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1)
        const ch = new MessageChannel()
        ports.push(ch.port1, ch.port2)
        return { laneId, sab, doorbellPort: ch.port1 }
      }

      const eventNotify = new SharedArrayBuffer(eventNotifyBytes(laneCap))
      let reqId = 1
      const initReply = (
        await host.handleRequest({
          id: reqId++,
          type: "init",
          config: {
            mounts: [{ at: "/", type: "tmpfs", createMountPoint: false }],
            eventNotify,
          },
        })
      ).response
      expect(initReply.ok).toBe(true)

      await host.handleRequest({
        id: reqId++,
        type: "initProcessCwd",
        contextKey: 1,
        cwd: "/",
      })

      // Attach all laneCap guest lanes concurrently (exceeding old 94 cap!).
      for (let i = 0; i < laneCap; i++) {
        const lane = makeGuestLane(100 + i)
        const reply = (
          await host.handleRequest({
            id: reqId++,
            type: "attachLane",
            laneId: lane.laneId,
            sab: lane.sab,
            doorbellPort: lane.doorbellPort,
            contextKey: 1,
            caller: TEST_CALLER,
          })
        ).response
        expect(reply.ok).toBe(true)
      }

      // (laneCap + 1)th guest lane hits ENOMEM.
      const overflow = makeGuestLane(100 + laneCap)
      const overflowReply = (
        await host.handleRequest({
          id: reqId++,
          type: "attachLane",
          laneId: overflow.laneId,
          sab: overflow.sab,
          doorbellPort: overflow.doorbellPort,
          contextKey: 1,
          caller: TEST_CALLER,
        })
      ).response
      expect(overflowReply.ok).toBe(false)
      if (!overflowReply.ok) expect(overflowReply.errno).toBe(Errno.ENOMEM)

      // Detach two high lanes and verify slot recycling re-admits cleanly.
      for (const detachId of [100 + laneCap - 1, 100 + 95]) {
        const detached = (
          await host.handleRequest({
            id: reqId++,
            type: "detachLane",
            laneId: detachId,
          })
        ).response
        expect(detached.ok).toBe(true)
      }
      for (const freshId of [10_000, 10_001]) {
        const fresh = makeGuestLane(freshId)
        const reply = (
          await host.handleRequest({
            id: reqId++,
            type: "attachLane",
            laneId: fresh.laneId,
            sab: fresh.sab,
            doorbellPort: fresh.doorbellPort,
            contextKey: 1,
            caller: TEST_CALLER,
          })
        ).response
        expect(reply.ok).toBe(true)
      }
    }

    // Explicit maxLanes option clamps admitted lanes below a larger installed eventNotify SAB.
    const cappedPorts: MessagePort[] = []
    cleanups.push(() => {
      for (const port of cappedPorts) port.close()
    })
    const makeCappedLane = (laneId: number) => {
      const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
      Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1)
      const ch = new MessageChannel()
      cappedPorts.push(ch.port1, ch.port2)
      return { laneId, sab, doorbellPort: ch.port1 }
    }
    const cappedHost = new VfsKernelWorkerHost(undefined, { maxLanes: 4 })
    cleanups.push(() => cappedHost.dispose())
    const cappedInit = (
      await cappedHost.handleRequest({
        id: 1,
        type: "init",
        config: {
          mounts: [{ at: "/", type: "tmpfs", createMountPoint: false }],
          eventNotify: new SharedArrayBuffer(eventNotifyBytes(100)),
        },
      })
    ).response
    expect(cappedInit.ok).toBe(true)
    await cappedHost.handleRequest({
      id: 2,
      type: "initProcessCwd",
      contextKey: 1,
      cwd: "/",
    })
    for (let i = 0; i < 4; i++) {
      const lane = makeCappedLane(20_000 + i)
      const reply = (
        await cappedHost.handleRequest({
          id: 3 + i,
          type: "attachLane",
          laneId: lane.laneId,
          sab: lane.sab,
          doorbellPort: lane.doorbellPort,
          contextKey: 1,
          caller: TEST_CALLER,
        })
      ).response
      expect(reply.ok).toBe(true)
    }
    const cappedOverflow = makeCappedLane(20_004)
    const cappedOverflowReply = (
      await cappedHost.handleRequest({
        id: 7,
        type: "attachLane",
        laneId: cappedOverflow.laneId,
        sab: cappedOverflow.sab,
        doorbellPort: cappedOverflow.doorbellPort,
        contextKey: 1,
        caller: TEST_CALLER,
      })
    ).response
    expect(cappedOverflowReply.ok).toBe(false)
    if (!cappedOverflowReply.ok) expect(cappedOverflowReply.errno).toBe(Errno.ENOMEM)

    // Growable eventNotify is rejected at kernel init before attaching any lane.
    const badHost = new VfsKernelWorkerHost()
    cleanups.push(() => badHost.dispose())
    const growableNotify = new SharedArrayBuffer(eventNotifyBytes(256), {
      maxByteLength: eventNotifyBytes(512),
    })
    const badReply = (
      await badHost.handleRequest({
        id: 1,
        type: "init",
        config: {
          mounts: [{ at: "/", type: "tmpfs", createMountPoint: false }],
          eventNotify: growableNotify,
        },
      })
    ).response
    expect(badReply.ok).toBe(false)
    if (!badReply.ok) expect(badReply.errno).toBe(Errno.EINVAL)

    // Dispatcher.setEventNotify aligns supervisor maxLanes directly.
    const engine = new VfsEngine()
    const supervisor = new LaneSupervisor()
    const dispatcher = new VfsKernelDispatcher(engine, supervisor)
    cleanups.push(() => dispatcher.close())
    dispatcher.setEventNotify(new SharedArrayBuffer(eventNotifyBytes(1_024)))
    expect(supervisor.maxLanes).toBe(1_024)
  })
})

describe("Slice B1: lazy ByteRing & TtyDiscipline conformance", () => {
  test("untouched 0 B backing, empty TCOFLUSH zero-discard guard, clear(), and trimIdle()", () => {
    const ring = new ByteRing(TTY_OUTPUT_CAP)
    expect(ring.backingByteLength).toBe(0)
    expect(ring.size).toBe(0)
    expect(ring.space).toBe(TTY_OUTPUT_CAP)
    expect(ring.popBytes(16)).toBe(EMPTY_BYTES)

    // Zero-byte and positive discard on 0 B buffer must never compute % 0 -> NaN.
    ring.discard(0)
    ring.discard(128)
    expect(ring.size).toBe(0)
    expect(ring.backingByteLength).toBe(0)

    expect(ring.pushByte(0x41)).toBe(true)
    expect(ring.backingByteLength).toBe(RING_MIN_BACKING_BYTES)
    expect(ring.peek()).toBe(0x41)
    expect(ring.popByte()).toBe(0x41)
    expect(ring.size).toBe(0)

    // trimIdle() keeps backing while non-empty and releases to 0 B when empty.
    expect(ring.pushByte(0x42)).toBe(true)
    ring.trimIdle()
    expect(ring.backingByteLength).toBe(RING_MIN_BACKING_BYTES)
    expect(ring.popByte()).toBe(0x42)
    ring.trimIdle()
    expect(ring.backingByteLength).toBe(0)

    // clear() resets directly to 0 B.
    expect(ring.pushSlice(new Uint8Array([1, 2, 3]), 0, 3)).toBe(3)
    expect(ring.backingByteLength).toBe(RING_MIN_BACKING_BYTES)
    ring.clear()
    expect(ring.size).toBe(0)
    expect(ring.backingByteLength).toBe(0)

    // Empty TCOFLUSH on a brand-new TtyDiscipline followed by first output bytes.
    const discipline = new TtyDiscipline()
    discipline.flush(TtyFlushSelector.TCOFLUSH)
    const msg = encoder.encode("hello after flush\n")
    expect(discipline.writeSlave(msg)).toBe(msg.byteLength)
    const out = expectReadBytes(discipline.readMaster(64))
    expect(decoder.decode(out)).toBe("hello after flush\r\n")
  })

  test("contiguous growth, wrapped growth (head > 0), and undoPushes across wrapped growth preserve exact FIFO bytes", () => {
    const fillPattern = (length: number, seed: number): Uint8Array => {
      const buf = new Uint8Array(length)
      for (let i = 0; i < length; i++) buf[i] = (seed + i * 17) & 0xff
      return buf
    }

    // 1. Contiguous growth (head = 1000, len = 2500 -> head + len = 3500 <= 4096, push 2000 -> grows to 8192).
    const contiguous = new ByteRing(TTY_OUTPUT_CAP)
    const advance1 = fillPattern(1_000, 1)
    const prefix1 = fillPattern(2_500, 2)
    expect(contiguous.pushSlice(advance1, 0, advance1.byteLength)).toBe(1_000)
    expect(contiguous.pushSlice(prefix1, 0, prefix1.byteLength)).toBe(2_500)
    expect(contiguous.popBytes(1_000)).toEqual(advance1)
    expect(contiguous.backingByteLength).toBe(RING_MIN_BACKING_BYTES)

    const suffix1 = fillPattern(2_000, 3)
    expect(contiguous.pushSlice(suffix1, 0, suffix1.byteLength)).toBe(2_000)
    expect(contiguous.backingByteLength).toBe(RING_MIN_BACKING_BYTES * 2)
    expect(contiguous.popBytes(2_500)).toEqual(prefix1)
    expect(contiguous.popBytes(2_000)).toEqual(suffix1)
    expect(contiguous.size).toBe(0)

    // 2. Wrapped growth (head = 3000, len = 2500 -> wraps across 4096 boundary, push 2000 -> linearizes into 8192).
    const wrapped = new ByteRing(TTY_OUTPUT_CAP)
    const advance2 = fillPattern(3_000, 4)
    const prefix2 = fillPattern(2_500, 5)
    expect(wrapped.pushSlice(advance2, 0, advance2.byteLength)).toBe(3_000)
    expect(wrapped.pushByte(prefix2[0]!)).toBe(true)
    expect(wrapped.popBytes(3_000)).toEqual(advance2)
    expect(wrapped.pushSlice(prefix2, 1, prefix2.byteLength - 1)).toBe(2_499)
    expect(wrapped.backingByteLength).toBe(RING_MIN_BACKING_BYTES)

    const suffix2 = fillPattern(2_000, 6)
    expect(wrapped.pushSlice(suffix2, 0, suffix2.byteLength)).toBe(2_000)
    expect(wrapped.backingByteLength).toBe(RING_MIN_BACKING_BYTES * 2)
    expect(wrapped.popBytes(2_500)).toEqual(prefix2)
    expect(wrapped.popBytes(2_000)).toEqual(suffix2)
    expect(wrapped.size).toBe(0)

    // 3. undoPushes across wrapped growth discards only post-mark bytes.
    const undoRing = new ByteRing(TTY_OUTPUT_CAP)
    const advance3 = fillPattern(3_500, 7)
    const kept = fillPattern(2_000, 8)
    expect(undoRing.pushSlice(advance3, 0, advance3.byteLength)).toBe(3_500)
    expect(undoRing.pushByte(kept[0]!)).toBe(true)
    undoRing.discard(3_500)
    expect(undoRing.pushSlice(kept, 1, kept.byteLength - 1)).toBe(1_999)
    const mark = undoRing.size
    expect(mark).toBe(2_000)
    expect(undoRing.backingByteLength).toBe(RING_MIN_BACKING_BYTES)
    const rolledBack = fillPattern(3_000, 9)
    expect(undoRing.pushSlice(rolledBack, 0, rolledBack.byteLength)).toBe(3_000)
    expect(undoRing.backingByteLength).toBe(RING_MIN_BACKING_BYTES * 2)
    undoRing.undoPushes(mark)
    expect(undoRing.size).toBe(mark)
    expect(undoRing.popBytes(mark)).toEqual(kept)
    expect(undoRing.size).toBe(0)
  })

  test("TtyDiscipline canonical, raw, IXON/XOFF undoPushes, and 64 KiB burst conformance", () => {
    // Canonical edit + echo + newline.
    const canon = new TtyDiscipline()
    canon.writeMaster(encoder.encode("ab\x7fc\n"))
    expect(decoder.decode(expectReadBytes(canon.readSlave(64)))).toBe("ac\n")
    expect(expectReadBytes(canon.readMaster(64)).byteLength).toBeGreaterThan(0)

    // Raw 64 KiB burst on both outputQueue and masterIngress.
    const raw = new TtyDiscipline()
    const rawTermios = createDefaultTermios()
    rawTermios.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO | TermiosLFlag.ISIG)
    rawTermios.oflag &= ~TermiosOFlag.OPOST
    rawTermios.iflag &= ~TermiosIFlag.ICRNL
    rawTermios.cc[TermiosCC.VMIN] = 1
    rawTermios.cc[TermiosCC.VTIME] = 0
    raw.setTermiosNow(rawTermios)

    const burst = new Uint8Array(TTY_OUTPUT_CAP)
    for (let i = 0; i < burst.byteLength; i++) burst[i] = i & 0xff
    expect(raw.writeSlave(burst)).toBe(TTY_OUTPUT_CAP)
    expect(raw.writeSlave(new Uint8Array([0x55]))).toBe(0)
    expect(expectReadBytes(raw.readMaster(TTY_OUTPUT_CAP))).toEqual(burst)

    const ingressBurst = new Uint8Array(TTY_MASTER_INGRESS_CAP)
    for (let i = 0; i < ingressBurst.byteLength; i++) ingressBurst[i] = (255 - i) & 0xff
    expect(raw.writeMaster(ingressBurst).consumed).toBe(TTY_MASTER_INGRESS_CAP)
    expect(expectReadBytes(raw.readSlave(TTY_MASTER_INGRESS_CAP))).toEqual(ingressBurst)

    // IXON stopped output + onMasterClose exercises undoPushes after growth.
    const ixon = new TtyDiscipline()
    const ixonTermios = createDefaultTermios()
    ixonTermios.iflag |= TermiosIFlag.IXON
    ixonTermios.oflag &= ~TermiosOFlag.OPOST
    ixon.setTermiosNow(ixonTermios)
    const beforeStop = new Uint8Array(3_000).fill(0x41)
    expect(ixon.writeSlave(beforeStop)).toBe(3_000)
    ixon.writeMaster(new Uint8Array([ixonTermios.cc[TermiosCC.VSTOP]!]))
    // Echo while stopped pushes beyond 4096 B backing; master close rolls back past stopped mark.
    ixon.writeMaster(new Uint8Array(2_000).fill(0x42))
    ixon.onMasterClose()
    expect(expectReadBytes(ixon.readMaster(4_096))).toEqual(beforeStop)
  })
})
