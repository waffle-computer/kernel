import { EpollCtlOp, EpollEventFlag } from "../core/wasi/event-fd-constants.js"
import { createEpollState, EpollRegistry } from "../vfs/kernel/epoll.js"
import { CanonicalOfd, OfdResourceKind, ProcessFdTable } from "../vfs/kernel/ofd.js"
import { bootEpochNs } from "../core/control/boot-clock.js"
import { describe, expect, test } from "bun:test"
import {
  EACCES,
  EAGAIN,
  EBADF,
  EINTR,
  EINVAL,
  EIO,
  ENOENT,
  ENOSPC,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTTY,
  ENXIO,
  EPERM,
  ESRCH,
} from "../core/control/errno.ts"
import { describeResource, DescriptorTable } from "../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { ProcessABI } from "../proc/abi.js"
import { allocateOwnerRequestArea, OwnerLaneView, OwnerRequestLane } from "../proc/owner/lane.js"
import {
  encodeOwnerTtyClose,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenCtty,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenSlave,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyRead,
  encodeOwnerTtySetMode,
  encodeOwnerTtyWrite,
} from "../proc/owner/request-codec.js"
import { readOutcome } from "../proc/outcome.js"
import { controlStore } from "../proc/control.js"
import {
  createSignalState,
  setSignalDisposition,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalClaim,
  SignalDisposition,
} from "../proc/signals.js"
import type { TtyCaller } from "../proc/tty/caller.js"
import {
  TtyController,
  type TtyControllerHost,
  type TtyParkContext,
} from "../proc/tty/controller.js"
import { runOwnerTtyLaneBlocking } from "../proc/tty/client.js"
import {
  createOwnerTtyTransport,
  decodeTtyEndpointReply,
  TTY_WRITE_MAX_BYTES,
  TtyEndpoint,
  TtyWait,
  type OwnerTtyRequestReply,
} from "../proc/tty/endpoint.js"
import {
  allocateTtyTable,
  createDefaultTermios,
  decodeTermios,
  decodeWinsize,
  TTY_JOB_CONTROL_RETRY,
  TTY_OUTPUT_CAP,
  encodeTermios,
  encodeWinsize,
  ensureTtyTableBootTime,
  DEFAULT_COMMAND_PTY_CAPACITY,
  MAX_TTY_GENERATION,
  TERMIOS_BYTES,
  TermiosCC,
  TermiosIFlag,
  TermiosLFlag,
  TermiosOFlag,
  TtyFlushSelector,
  TtyIoctl,
  TtyOpenFlag,
  TtyTableView,
  TTY_GROUP_ID,
} from "../proc/tty/table.js"
import { DevfsDriver } from "../vfs/devfs.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../vfs/transport/lane-layout.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { createRuntime } from "../runtime.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { inProcessOwner } from "./owner-page-helpers.js"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { ProcessError, Signal } from "../proc/types.js"
import { captureProcRow } from "../proc/directory/procfs-rows.js"
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

function makeCaller(overrides: Partial<TtyCaller> = {}): TtyCaller {
  return {
    imageKey: 1,
    holder: overrides.imageKey ?? 1,
    pid: 100,
    logicalPid: 100,
    pgid: 100,
    sid: 100,
    uid: 1000,
    gid: 1000,
    ...overrides,
  }
}

type ControllerHooks = Partial<
  Pick<
    TtyControllerHost,
    "isCallerStopped" | "resolveCaller" | "signalSessionLeader" | "onSlotNotify"
  >
>

function makeController(hooks: ControllerHooks = {}) {
  const tableBuf = allocateTtyTable()
  const table = new TtyTableView(tableBuf)
  const signals: { kind: "group" | "leader"; sid: number; pgid?: number; signal: number }[] = []
  const liveGroups = new Set<string>(["100:100", "100:101", "200:200"])
  let sigttouIgnored = false
  let sigttinIgnored = false
  let orphanedGroup = false
  let callerHandledSignal = false
  let nextTimerId = 1
  const timers = new Map<number, { cb: () => void; ms: number }>()

  const controller = new TtyController(tableBuf, {
    signalGroup(sessionId, pgid, signal) {
      signals.push({ kind: "group", sid: sessionId, pgid, signal })
      return {
        callerStopped: !callerHandledSignal,
        callerHandled: callerHandledSignal,
      }
    },
    signalSessionLeader(sessionId, signal) {
      signals.push({ kind: "leader", sid: sessionId, signal })
    },
    hasLiveGroupInSession: (sid, pgid) => liveGroups.has(`${sid}:${pgid}`),
    isSigttouIgnoredOrBlocked: () => sigttouIgnored,
    isSigttinIgnoredOrBlocked: () => sigttinIgnored,
    isOrphanedProcessGroup: () => orphanedGroup,
    setTimeout: ((cb: () => void, ms: number) => {
      const id = nextTimerId++
      timers.set(id, { cb, ms })
      return id as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number)
    }) as typeof clearTimeout,
    ...hooks,
  })

  const fireNextTimer = () => {
    const first = timers.entries().next()
    if (first.done) return false
    const [id, entry] = first.value
    timers.delete(id)
    entry.cb()
    return true
  }

  return {
    tableBuf,
    table,
    controller,
    signals,
    liveGroups,
    timers,
    fireNextTimer,
    setSigttouIgnored: (v: boolean) => {
      sigttouIgnored = v
    },
    setSigttinIgnored: (v: boolean) => {
      sigttinIgnored = v
    },
    setOrphanedGroup: (v: boolean) => {
      orphanedGroup = v
    },
    setCallerHandledSignal: (v: boolean) => {
      callerHandledSignal = v
    },
  }
}

function makeParkHarness() {
  let parked = false
  let cancelled = false
  let claimed = false
  let completed: { result: number; payload?: Uint8Array } | undefined
  const park: TtyParkContext = {
    onPark() {
      parked = true
    },
    tryClaim() {
      if (cancelled || claimed) return false
      claimed = true
      return true
    },
    complete(result, payload) {
      completed = { result, payload }
    },
  }
  return {
    park,
    get parked() {
      return parked
    },
    get completed() {
      return completed
    },
    cancel() {
      cancelled = true
    },
  }
}

function u32(payload: Uint8Array | undefined): number {
  if (!payload || payload.byteLength < 4) throw new Error("missing u32 payload")
  return new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true)
}

function createDirectAbi(
  controller: TtyController,
  tableBuf: SharedArrayBuffer,
  caller: TtyCaller,
) {
  const table = new TtyTableView(tableBuf)
  const transport = createOwnerTtyTransport(table, (body) => {
    // Decode isn't needed for direct harness; instead build a tiny local TtyEndpointTransport!
    throw new Error(`unexpected raw owner frame len=${body.byteLength}`)
  })
  void transport
  const localTransport = {
    table,
    read(endpointId: number, maxBytes: number, wait: TtyWait): OwnerTtyRequestReply {
      const op = controller.read(caller, endpointId, maxBytes, wait === TtyWait.NONBLOCK)
      if (op.kind === "parked") return { result: -EAGAIN, payload: new Uint8Array(0) }
      return { result: op.result, payload: op.payload ?? new Uint8Array(0) }
    },
    write(endpointId: number, bytes: Uint8Array, wait: TtyWait): number {
      const op = controller.write(caller, endpointId, bytes, wait === TtyWait.NONBLOCK)
      return op.kind === "parked" ? -EAGAIN : op.result
    },
    ioctl(
      endpointId: number,
      request: number,
      argInt: number,
      payload: Uint8Array,
    ): OwnerTtyRequestReply {
      const op = controller.ioctl(caller, endpointId, request, argInt, payload)
      if (op.kind === "parked") return { result: -EAGAIN, payload: new Uint8Array(0) }
      return { result: op.result, payload: op.payload ?? new Uint8Array(0) }
    },
    abandonRead(): void {
      controller.abandonRead(caller)
    },
    close(endpointId: number): void {
      controller.closeHold(caller.imageKey, endpointId)
    },
    wrapEndpoint(
      info: { slot: number; generation: number; endpointId: number; role: "master" | "slave" },
      flags: number,
      fdflagsBuffer?: SharedArrayBuffer,
    ): TtyEndpoint {
      const initial = (flags & TtyOpenFlag.NONBLOCK) !== 0 ? FDFLAG_NONBLOCK : 0
      return new TtyEndpoint(
        info.slot,
        info.generation,
        info.endpointId,
        info.role,
        localTransport,
        fdflagsBuffer,
        initial,
      )
    },
  }
  const memory = new WebAssembly.Memory({ initial: 1 })
  const descriptors = new DescriptorTable()
  const signals = {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: new BigInt64Array(new SharedArrayBuffer(8)),
  }
  const abi = new ProcessABI({
    processIdentity: { pid: caller.logicalPid, parentPid: 0 },
    memory,
    descriptors,
    fs: {} as never,
    pid: caller.pid,
    service: {
      cwd: () => "/",
      wait: () => null,
      waitid: () => null,
      childExited: () => false,
      startStatus: () => 0,
      waitJob: () => null,
      jobEmpty: () => true,
      jobCleanupReady: () => true,
      kill() {},
      killJob() {},
      jobOf: () => 1,
      defaultSignal() {},
    },
    signals,
    ttyOpenpt: (flags) => localTransport.wrapEndpoint(controller.openPtmx(caller, flags), flags),
    ttyOpenPeer: (master, flags) =>
      localTransport.wrapEndpoint(
        controller.openPeerByMaster(caller, master.endpointId, flags),
        flags,
      ),
  })
  return { abi, memory, descriptors, localTransport }
}

function flowPair(hooks?: ControllerHooks) {
  const { controller, table } = makeController(hooks)
  const c = makeCaller()
  const m = controller.openPtmx(c, 0)
  const empty = new Uint8Array(0)
  controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, empty)
  const s = controller.openPeerByMaster(c, m.endpointId, 0)
  const t = createDefaultTermios()
  t.iflag |= TermiosIFlag.IXON
  t.oflag |= TermiosOFlag.ONOCR
  function apply(request: number, end = s, park?: TtyParkContext) {
    const buf = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, buf)
    return controller.ioctl(c, end.endpointId, request, 0, buf, park)
  }
  expect(apply(TtyIoctl.TCSETS)).toEqual({ kind: "done", result: 0 })
  const input = (bytes: string) => controller.write(c, m.endpointId, enc.encode(bytes), true)
  const parkWrite = (bytes: string) => {
    const w = makeParkHarness()
    expect(controller.write(c, s.endpointId, enc.encode(bytes), false, w.park)).toEqual({
      kind: "parked",
    })
    return w
  }
  return { controller, table, c, m, s, t, apply, input, parkWrite }
}

test("a setter publishes a newly readable line before returning", async () => {
  await checkFirstPoll(false)
})

test("a setter repeats an already collected input edge before returning", async () => {
  await checkFirstPoll(true)
})

async function checkFirstPoll(alreadyReadable: boolean): Promise<void> {
  const { controller, table, c, s, t, input } = flowPair()
  const caller = { contextKey: 1, pid: c.pid, isMainClaim: true }
  const registry = new EpollRegistry({ ttyTables: new Map([[caller.contextKey, table]]) })
  const state = createEpollState(0)
  const epOfd = new CanonicalOfd({ kind: OfdResourceKind.EPOLL, state })
  registry.bindEpollOfd(epOfd)
  const targetOfd = new CanonicalOfd({
    kind: OfdResourceKind.TTY,
    endpointId: s.endpointId,
    role: s.role,
  })
  const poll = () => registry.evaluate(state, caller, 1, true).events.length
  try {
    await registry.ctl({
      epOfd,
      targetOfd,
      targetFd: 3,
      op: EpollCtlOp.ADD,
      rawEvents: EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET,
      data: 1n,
      caller,
      fds: new ProcessFdTable(undefined, { lockOwnerPid: c.pid }),
    })
    // Consume the first edge for a complete line but leave the bytes unread.
    input(alreadyReadable ? "x\n" : "x")
    expect(poll()).toBe(Number(alreadyReadable))
    expect(poll()).toBe(0)
    t.lflag &= ~TermiosLFlag.ICANON
    const payload = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, payload)
    // The echo is still unread.
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETSW, 0, payload)).toEqual({
      kind: "done",
      result: 0,
    })
    expect([poll(), poll()]).toEqual([1, 0])
  } finally {
    registry.releaseOfd(targetOfd)
    registry.releaseOfd(epOfd)
    controller.dispose()
  }
}

test("freeing the terminal during a waiter pass answers each claimed writer once", () => {
  const { controller, c, m, s, parkWrite } = flowPair()
  controller.write(c, s.endpointId, new Uint8Array(TTY_OUTPUT_CAP).fill(0x78), true)
  const first = parkWrite("a")
  const replies: number[] = []
  const second = makeParkHarness()
  const park: TtyParkContext = {
    ...second.park,
    tryClaim() {
      if (!second.park.tryClaim()) return false
      controller.dispose()
      return true
    },
    complete(result) {
      replies.push(result)
    },
  }
  expect(controller.write(c, s.endpointId, enc.encode("b"), false, park).kind).toBe("parked")
  expect(controller.read(c, m.endpointId, 2, true)).toMatchObject({ result: 2 })
  expect(first.completed?.result).toBe(1)
  expect(replies).toHaveLength(1)
  expect(controller.liveCount).toBe(0)
})

test("a parked read sees the remaining line and a parked write sees its output at completion", () => {
  const { controller, table, c, s, t, apply, input } = flowPair()
  t.lflag &= ~TermiosLFlag.ECHO
  apply(TtyIoctl.TCSETS)
  const replies: number[] = []
  const park: TtyParkContext = {
    onPark() {},
    tryClaim: () => true,
    complete(result, payload) {
      replies.push(result)
      const slot = table.readSlot(s.slot)
      if (payload) {
        expect(payload).toEqual(enc.encode("a\n"))
        expect(slot.slave.nbytes).toBe(2)
        return
      }
      expect(slot.master.nbytes).toBe(1)
    },
  }
  expect(controller.read(c, s.endpointId, 8, false, park)).toEqual({ kind: "parked" })
  input("a\nb\n")
  input("\x13")
  expect(controller.write(c, s.endpointId, enc.encode("x"), false, park)).toEqual({
    kind: "parked",
  })
  input("\x11")
  expect(replies).toEqual([2, 1])
  controller.dispose()
})

describe("IXON writer admission and master visibility", () => {
  test.each(["start", "clear", "close"])(
    "a parked writer cannot claim space until %s",
    (action) => {
      const { controller, table, c, m, s, t, apply, input, parkWrite } = flowPair()
      const fill = new Uint8Array(TTY_OUTPUT_CAP).fill(0x78)
      controller.write(c, s.endpointId, fill, true)
      const writer = parkWrite("W")
      input("\x13")
      expect(controller.read(c, m.endpointId, TTY_OUTPUT_CAP, true)).toMatchObject({
        payload: fill,
      })
      expect(writer.completed).toBeUndefined()
      expect(table.readiness(s.slot, s.generation, s.role).writable).toBe(false)
      expect(controller.write(c, s.endpointId, enc.encode("B"), true)).toEqual({
        kind: "done",
        result: -EAGAIN,
      })
      const notify = table.notificationCell(s.slot, s.role)
      const before = Atomics.load(notify, 0)
      if (action === "start") input("\x11")
      if (action === "clear") {
        t.iflag &= ~TermiosIFlag.IXON
        apply(TtyIoctl.TCSETS)
      }
      if (action === "close") controller.closeHold(c.holder, m.endpointId)
      expect(writer.completed?.result).toBe(action === "close" ? -EIO : 1)
      expect(Atomics.load(notify, 0)).not.toBe(before)
      if (action !== "close") {
        expect(controller.read(c, m.endpointId, 8, true)).toMatchObject({
          payload: enc.encode("W"),
        })
      }
      controller.dispose()
      expect(controller.liveCount).toBe(0)
    },
  )

  test.each(["start", "setter"])(
    "a zero-width CR can wake with POLLOUT still clear via %s",
    (via) => {
      const { controller, table, c, m, s, t, apply, input, parkWrite } = flowPair()
      const setter = via === "setter"
      input("\x13")
      // Quoted data would hit the line limit. Raw NUL echoes one byte with ECHOCTL off.
      t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHOCTL)
      apply(TtyIoctl.TCSETS)
      controller.write(c, m.endpointId, new Uint8Array(TTY_OUTPUT_CAP - 2), true)
      input("\n")
      const cr = parkWrite("\r")
      const lf = parkWrite("\n")
      const notify = table.notificationCell(s.slot, s.role)
      const before = Atomics.load(notify, 0)
      const { slaveInSeq, slaveOutSeq } = table.readSlot(s.slot)
      if (setter) {
        t.iflag &= ~TermiosIFlag.IXON
        expect(apply(TtyIoctl.TCSETS)).toEqual({ kind: "done", result: 0 })
      } else {
        input("\x11")
      }
      // The setter wakes the unread input, not the output watch.
      expect(Atomics.load(notify, 0)).toBe(before + Number(setter))
      expect(table.readSlot(s.slot)).toMatchObject({
        slaveInSeq: slaveInSeq + Number(setter),
        slaveOutSeq,
      })
      expect(cr.completed?.result).toBe(1)
      expect(lf.completed).toBeUndefined()
      expect(table.readiness(s.slot, s.generation, s.role).writable).toBe(false)
      expect(controller.read(c, m.endpointId, 2, true)).toMatchObject({ result: 2 })
      expect(lf.completed?.result).toBe(1)
      controller.dispose()
    },
  )

  test("TCSAFLUSH with unread output drops the input and leaves no extra input edge", () => {
    const { controller, table, c, m, s, apply, input } = flowPair()
    input("x\n")
    const before = table.readSlot(s.slot)
    expect(before.slave.readable).toBe(true)
    expect(apply(TtyIoctl.TCSETSF)).toEqual({ kind: "done", result: 0 })
    const after = table.readSlot(s.slot)
    expect(after.slaveInSeq).toBe(before.slaveInSeq)
    expect(after.slave).toMatchObject({ readable: false, nbytes: 0 })
    expect(controller.read(c, m.endpointId, 8, true)).toMatchObject({ result: 3 })
    controller.dispose()
  })

  test("hidden feedback survives a drain, last slave close and reopen", () => {
    const { controller, table, c, m, s, input, apply } = flowPair()
    const empty = new Uint8Array()
    input("\x13x\n")
    expect(controller.ioctl(c, m.endpointId, TtyIoctl.FIONREAD, 0, empty)).toMatchObject({
      payload: new Uint8Array(4),
    })
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSBRK, 1, empty)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(apply(TtyIoctl.TCSETSW)).toEqual({ kind: "done", result: 0 })
    const guest = makeParkHarness()
    const host = makeParkHarness()
    expect(controller.read(c, m.endpointId, 8, false, guest.park).kind).toBe("parked")
    expect(controller.read(c, m.endpointId, 8, false, host.park, true).kind).toBe("parked")
    controller.closeHold(c.holder, s.endpointId)
    expect(guest.completed?.result).toBe(-EIO)
    expect(table.readiness(m.slot, m.generation, m.role).poll).toBe(
      PollEvent.POLLHUP | PollEvent.POLLOUT,
    )
    const reopened = controller.openPeerByMaster(c, m.endpointId, 0)
    expect(table.readiness(reopened.slot, reopened.generation, reopened.role).writable).toBe(false)
    expect(host.completed).toBeUndefined()
    input("\x11")
    expect(host.completed).toEqual({ result: 3, payload: enc.encode("x\r\n") })
    controller.dispose()
  })

  test("continuing a writer after START publishes its newly readable output", () => {
    let stopped = false
    const child = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101 })
    const { controller, table, c, m, input } = flowPair({
      isCallerStopped: (caller) => stopped && caller.logicalPid === child.logicalPid,
    })
    const s = controller.openSlaveBySlot(child, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    input("\x13")
    const writer = makeParkHarness()
    expect(controller.write(child, s.endpointId, enc.encode("W"), false, writer.park).kind).toBe(
      "parked",
    )
    stopped = true
    input("\x11")
    expect(writer.completed).toBeUndefined()
    expect(table.readiness(m.slot, m.generation, m.role).readable).toBe(false)
    stopped = false
    controller.onProcessContinued(child.logicalPid, new Set())
    expect(writer.completed?.result).toBe(1)
    expect(table.readiness(m.slot, m.generation, m.role)).toMatchObject({
      readable: true,
      nbytes: 1,
    })
    expect(controller.read(c, m.endpointId, 8, true)).toMatchObject({ payload: enc.encode("W") })
    controller.dispose()
  })

  test("close-induced SIGCONT publishes hangup only after unread input is discarded", () => {
    const snapshots: number[] = []
    let closing = false
    let continued = false
    const { controller, table, c, m, s, input, parkWrite } = flowPair({
      signalSessionLeader(sid, signal) {
        if (signal !== Signal.SIGCONT) return
        continued = true
        controller.onProcessContinued(sid, new Set())
      },
      onSlotNotify() {
        if (!closing) return
        const state = table.readiness(s.slot, s.generation, s.role)
        if (state.hangup) snapshots.push(state.nbytes!)
      },
    })
    input("\x13a\n")
    expect(table.readiness(s.slot, s.generation, s.role).nbytes).toBe(2)
    const writer = parkWrite("W")
    closing = true
    controller.closeHold(c.holder, m.endpointId)
    expect(continued).toBe(true)
    expect(writer.completed?.result).toBe(-EIO)
    expect(snapshots).toEqual([0])
    expect(controller.read(c, s.endpointId, 8, true)).toMatchObject({ result: 0 })
    controller.dispose()
  })

  test("cancelled and interrupted writers do not emit on restart", () => {
    const { controller, c, m, input, parkWrite } = flowPair()
    input("\x13")
    const cancelled = parkWrite("C")
    cancelled.cancel()
    const interrupted = parkWrite("I")
    controller.onProcessContinued(c.logicalPid, new Set([c.imageKey]))
    expect(interrupted.completed?.result).toBe(-EINTR)
    input("\x11")
    expect(cancelled.completed).toBeUndefined()
    expect(controller.read(c, m.endpointId, 8, true)).toMatchObject({ result: -EAGAIN })
    controller.dispose()
  })
})

describe("TtyController — table publication, slots, locks, and lifecycle", () => {
  test("TtyTable reports slot state before open, locked, unlocked, and after master close with monotonic generations", () => {
    const { table, controller } = makeController()
    const c = makeCaller()

    // Before open
    expect(table.readSlot(0)).toMatchObject({ live: false, openable: false, generation: 0 })

    // Open master -> live + openable (exists in /dev/pts), locked until TIOCSPTLCK(0)
    const m1 = controller.openPtmx(c, 0)
    expect(m1.slot).toBe(0)
    expect(m1.generation).toBe(1)
    expect(table.readSlot(0)).toMatchObject({
      live: true,
      openable: true,
      locked: true,
      generation: 1,
      uid: 1000,
      mode: 0o620,
    })

    // A locked slave refuses its open with EIO, as Linux's pty_open does
    expect(() => controller.openPeerByMaster(c, m1.endpointId, 0)).toThrow(ProcessError)
    try {
      controller.openPeerByMaster(c, m1.endpointId, 0)
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }

    // Unlock via TIOCSPTLCK(0) -> now openable!
    const unlock = controller.ioctl(c, m1.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    expect(unlock).toEqual({ kind: "done", result: 0 })
    expect(table.readSlot(0)).toMatchObject({ live: true, openable: true, locked: false })

    // Open slave peer
    const s1 = controller.openPeerByMaster(c, m1.endpointId, 0)
    expect(s1.slot).toBe(0)
    expect(s1.generation).toBe(1)
    expect(s1.role).toBe("slave")

    // Closing master marks slot !openable and signals hangup while slave holds slot live
    controller.closeHold(c.imageKey, m1.endpointId)
    expect(table.readSlot(0)).toMatchObject({ live: true, openable: false, generation: 1 })
    expect(table.readiness(0, 1, "slave").hangup).toBe(true)

    // Slot 0 cannot be reused until last slave hold also drops!
    const m2 = controller.openPtmx(c, 0)
    expect(m2.slot).toBe(1)
    controller.closeHold(c.imageKey, s1.endpointId)
    expect(table.readSlot(0)).toMatchObject({ live: false, openable: false, generation: 1 })

    // Now slot 0 is free and reuses with incremented generation = 2
    const m3 = controller.openPtmx(c, 0)
    expect(m3.slot).toBe(0)
    expect(m3.generation).toBe(2)

    // Stale generation readiness check reports hangup; stale endpointId throws EBADF
    expect(table.readiness(0, 1, "slave").hangup).toBe(true)
    expect(() => controller.read(c, s1.endpointId, 16, true)).toThrow(ProcessError)
    try {
      controller.read(c, s1.endpointId, 16, true)
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EBADF)
    }

    controller.dispose()
  })

  test("devpts parity: lock state, EIO before the permission-checked open, tty group access, owner-only mode changes", () => {
    const { table, controller } = makeController()
    const owner = makeCaller()
    const m = controller.openPtmx(owner, 0)
    const lockState = () => {
      const op = controller.ioctl(owner, m.endpointId, TtyIoctl.TIOCGPTLCK, 0, new Uint8Array(0))
      if (op.kind !== "done" || !op.payload) throw new Error("TIOCGPTLCK parked")
      return new DataView(op.payload.buffer, op.payload.byteOffset, 4).getInt32(0, true)
    }
    const errnoOf = (operation: () => unknown) => {
      try {
        operation()
      } catch (error) {
        return (error as ProcessError).errno
      }
      return 0
    }
    expect(lockState()).toBe(1)
    expect(errnoOf(() => controller.openSlaveBySlot(owner, m.slot, m.generation, 0))).toBe(EIO)

    // A stranger outside the tty group fails the mode check before the lock check, as on Linux.
    const stranger = makeCaller({ imageKey: 2, uid: 3000, gid: 3000 })
    expect(errnoOf(() => controller.openSlaveBySlot(stranger, m.slot, m.generation, 0))).toBe(
      EACCES,
    )

    controller.ioctl(owner, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    expect(lockState()).toBe(0)

    // Mode 0620 lets the tty group (gid 5) write, whatever the opener's own group.
    const ttyMember = makeCaller({ imageKey: 3, uid: 2000, gid: 2000, groups: [TTY_GROUP_ID] })
    const writeOnly = TtyOpenFlag.WRONLY | TtyOpenFlag.NOCTTY
    expect(controller.openSlaveBySlot(ttyMember, m.slot, m.generation, writeOnly).role).toBe(
      "slave",
    )
    expect(
      errnoOf(() => controller.openSlaveBySlot(stranger, m.slot, m.generation, writeOnly)),
    ).toBe(EACCES)

    expect(errnoOf(() => controller.setSlaveMode(stranger, m.slot, m.generation, 0o666))).toBe(
      EPERM,
    )
    controller.setSlaveMode(owner, m.slot, m.generation, 0o2600)
    // The owner is outside the tty group, so set-group-id drops as in Linux's setattr_prepare.
    expect(table.readSlot(m.slot).mode).toBe(0o600)
    expect(
      errnoOf(() => controller.openSlaveBySlot(ttyMember, m.slot, m.generation, writeOnly)),
    ).toBe(EACCES)
    const root = makeCaller({ imageKey: 4, uid: 0, gid: 0 })
    controller.setSlaveMode(root, m.slot, m.generation, 0o2620)
    expect(table.readSlot(m.slot).mode).toBe(0o2620)
    expect(errnoOf(() => controller.setSlaveMode(owner, m.slot, m.generation + 1, 0o600))).toBe(
      ENOENT,
    )
    controller.dispose()
  })

  test("PTY capacity exhaustion returns ENOSPC and recovers cleanly after release", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const ids: number[] = []
    for (let i = 0; i < DEFAULT_COMMAND_PTY_CAPACITY; i++) {
      ids.push(controller.openPtmx(c, 0).endpointId)
    }
    expect(() => controller.openPtmx(c, 0)).toThrow(ProcessError)
    try {
      controller.openPtmx(c, 0)
    } catch (e) {
      expect((e as ProcessError).errno).toBe(ENOSPC)
    }

    // Release one slot -> next openPtmx succeeds and reuses that slot
    controller.closeHold(c.imageKey, ids[17]!)
    const reused = controller.openPtmx(c, 0)
    expect(reused.slot).toBe(17)
    expect(reused.generation).toBe(2)
    controller.dispose()
  })
})

describe("TtyController — controlling terminals, sessions, background groups, and holds", () => {
  test("O_NOCTTY, TIOCSCTTY, foreign session refusal, non-leader vs leader TIOCNOTTY, and leader exit", () => {
    const { controller, signals, table } = makeController()
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const member = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 101, sid: 100 })
    const foreign = makeCaller({ imageKey: 3, pid: 200, logicalPid: 200, pgid: 200, sid: 200 })

    const m = controller.openPtmx(leader, 0)
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))

    // O_NOCTTY peer open does NOT acquire controlling terminal
    const s = controller.openPeerByMaster(leader, m.endpointId, TtyOpenFlag.NOCTTY)
    expect(controller.controllingSlotOf(leader.logicalPid)).toBeUndefined()

    // Explicit TIOCSCTTY by session leader acquires controlling terminal
    expect(
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    })
    expect(controller.controllingSlotOf(leader.logicalPid)).toBe(m.slot)

    expect(table.foregroundGroup(m.slot, leader.sid)).toBe(leader.pgid)

    // Spawned member inherits processCtty
    controller.onSpawnProcess(leader.logicalPid, member.logicalPid, false)
    expect(controller.controllingSlotOf(member.logicalPid)).toBe(m.slot)

    // Foreign session refused on TIOCSCTTY and TIOCSPGRP (EPERM)
    const fs = controller.openSlaveBySlot(foreign, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    expect(() =>
      controller.ioctl(foreign, fs.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
    ).toThrow(ProcessError)
    try {
      controller.ioctl(foreign, fs.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0))
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EPERM)
    }
    try {
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSPGRP, 200, new Uint8Array(0))
      throw new Error("expected EPERM")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EPERM)
    }

    // Leader transfers foreground group to member's pgid 101
    expect(
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSPGRP, 101, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    })
    expect(table.foregroundGroup(m.slot, leader.sid)).toBe(member.pgid)
    const gp = controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCGPGRP, 0, new Uint8Array(0))
    expect(gp.kind === "done" && u32(gp.payload)).toBe(101)
    const gs = controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCGSID, 0, new Uint8Array(0))
    expect(gs.kind === "done" && u32(gs.payload)).toBe(100)

    // Non-leader TIOCNOTTY detaches ONLY member while leader keeps controlling terminal!
    const ms = controller.openSlaveBySlot(member, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    expect(
      controller.ioctl(member, ms.endpointId, TtyIoctl.TIOCNOTTY, 0, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    })
    expect(controller.controllingSlotOf(member.logicalPid)).toBeUndefined()
    expect(controller.controllingSlotOf(leader.logicalPid)).toBe(m.slot)
    expect(signals).toEqual([])

    // Session leader exit under a live master detaches the session and sends HUP alone,
    // while master stays live and slave can be reopened cleanly!
    controller.onSessionLeaderExit(100)
    expect(table.foregroundGroup(m.slot, leader.sid)).toBeUndefined()
    expect(controller.controllingSlotOf(leader.logicalPid)).toBeUndefined()
    expect(signals).toEqual([{ kind: "group", sid: 100, pgid: 101, signal: Signal.SIGHUP }])
    // Slave reopen under live master succeeds and foreign session can now take ctty!
    const reopened = controller.openSlaveBySlot(foreign, m.slot, m.generation, 0)
    expect(controller.controllingSlotOf(foreign.logicalPid)).toBe(m.slot)
    expect(reopened.slot).toBe(m.slot)
    expect(table.foregroundGroup(m.slot, leader.sid)).toBeUndefined()
    expect(table.foregroundGroup(m.slot, foreign.sid)).toBe(foreign.pgid)
    controller.dispose()
  })

  test("K8 background group matrix: SIGTTIN/SIGTTOU stop/retry, caught -> EINTR, ignored/blocked, and orphaned -> EIO", () => {
    const {
      controller,
      signals,
      setSigttouIgnored,
      setSigttinIgnored,
      setOrphanedGroup,
      setCallerHandledSignal,
    } = makeController()
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const bg = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 101, sid: 100 })

    const m = controller.openPtmx(leader, 0)
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(leader, m.endpointId, 0)
    const bgTransfer = controller.retainTransfer(leader.imageKey, s.endpointId)
    const bgS = controller.adoptTransfer(bg.imageKey, bgTransfer.transferId)
    controller.onSpawnProcess(leader.logicalPid, bg.logicalPid, false)

    // 1. Non-orphaned background read with default SIGTTIN -> signals SIGTTIN and requests stop-retry.
    try {
      controller.read(bg, bgS.endpointId, 16, true)
      throw new Error("expected TTY_JOB_CONTROL_RETRY")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(-TTY_JOB_CONTROL_RETRY)
    }
    expect(signals.splice(0)).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGTTIN },
    ])

    // 2. Caught SIGTTIN -> delivers SIGTTIN and fails EINTR.
    setCallerHandledSignal(true)
    try {
      controller.read(bg, bgS.endpointId, 16, true)
      throw new Error("expected EINTR")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EINTR)
    }
    expect(signals.splice(0)).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGTTIN },
    ])
    setCallerHandledSignal(false)

    // 3. Ignored/blocked SIGTTIN -> fails EIO without signaling.
    setSigttinIgnored(true)
    try {
      controller.read(bg, bgS.endpointId, 16, true)
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    expect(signals).toEqual([])
    setSigttinIgnored(false)

    // 4. Orphaned background read -> fails EIO without signaling.
    setOrphanedGroup(true)
    try {
      controller.read(bg, bgS.endpointId, 16, true)
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    expect(signals).toEqual([])
    setOrphanedGroup(false)

    // 5. Background write succeeds when TOSTOP is clear.
    expect(controller.write(bg, bgS.endpointId, enc.encode("ok"), true)).toEqual({
      kind: "done",
      result: 2,
    })

    // 6. Enable TOSTOP -> non-orphaned background write/mutate signals SIGTTOU and requests stop-retry.
    const t = createDefaultTermios()
    t.lflag |= TermiosLFlag.TOSTOP
    const tBuf = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, tBuf)
    expect(controller.ioctl(leader, s.endpointId, TtyIoctl.TCSETS, 0, tBuf)).toEqual({
      kind: "done",
      result: 0,
    })
    try {
      controller.write(bg, bgS.endpointId, enc.encode("no"), true)
      throw new Error("expected TTY_JOB_CONTROL_RETRY")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(-TTY_JOB_CONTROL_RETRY)
    }
    expect(signals.splice(0)).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGTTOU },
    ])

    // 7. Caught SIGTTOU on mutating ioctl -> delivers SIGTTOU and fails EINTR.
    setCallerHandledSignal(true)
    try {
      controller.ioctl(
        bg,
        bgS.endpointId,
        TtyIoctl.TCFLSH,
        TtyFlushSelector.TCIFLUSH,
        new Uint8Array(0),
      )
      throw new Error("expected EINTR")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EINTR)
    }
    expect(signals.splice(0)).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGTTOU },
    ])
    setCallerHandledSignal(false)

    // 8. Orphaned background write(TOSTOP) and mutating ioctl -> fail EIO without signaling.
    setOrphanedGroup(true)
    try {
      controller.write(bg, bgS.endpointId, enc.encode("no"), true)
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    try {
      controller.ioctl(
        bg,
        bgS.endpointId,
        TtyIoctl.TCFLSH,
        TtyFlushSelector.TCIFLUSH,
        new Uint8Array(0),
      )
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    expect(signals).toEqual([])
    setOrphanedGroup(false)

    // 9. When SIGTTOU is ignored/blocked, both write(TOSTOP) and mutating ioctls succeed!
    setSigttouIgnored(true)
    expect(controller.write(bg, bgS.endpointId, enc.encode("yes"), true)).toEqual({
      kind: "done",
      result: 3,
    })
    expect(
      controller.ioctl(
        bg,
        bgS.endpointId,
        TtyIoctl.TCFLSH,
        TtyFlushSelector.TCIFLUSH,
        new Uint8Array(0),
      ),
    ).toEqual({ kind: "done", result: 0 })
    controller.dispose()
  })

  test("acquiring a new controlling terminal forgets the old foreground group", () => {
    const { controller, signals } = makeController()
    const leader = makeCaller()
    const open = () => {
      const master = controller.openPtmx(leader, 0)
      controller.ioctl(leader, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      const slave = controller.openPeerByMaster(leader, master.endpointId, 0)
      return { master, slave }
    }
    const { master, slave } = open()
    controller.ioctl(leader, slave.endpointId, TtyIoctl.TIOCSPGRP, 101, new Uint8Array(0))
    controller.closeHold(leader.holder, master.endpointId)
    expect(signals.map((entry) => entry.kind)).toEqual(["leader", "leader"])
    signals.length = 0
    open()
    controller.onSessionLeaderExit(leader.sid)
    expect(signals).toEqual([
      { kind: "group", sid: leader.sid, pgid: leader.pgid, signal: Signal.SIGHUP },
    ])
    controller.dispose()
  })

  test("forced image retirement holding inherited master closes pair and wakes parked slave readers/writers", () => {
    const { controller, signals } = makeController()
    const parent = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const child = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 100, sid: 100 })

    const m = controller.openPtmx(parent, 0)
    controller.ioctl(parent, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(parent, m.endpointId, 0)

    // Transfer master to child image, then retire parent image -> master stays alive via transfer!
    const masterTransfer = controller.retainTransfer(parent.imageKey, m.endpointId)
    const slaveTransfer = controller.retainTransfer(parent.imageKey, s.endpointId)
    controller.retireImage(parent.imageKey)

    // Adopt into child image -> pair is STILL alive!
    controller.adoptTransfer(child.imageKey, masterTransfer.transferId)
    controller.adoptTransfer(child.imageKey, slaveTransfer.transferId)

    // Park a slave read on image 3
    const reader = makeCaller({ imageKey: 3, pid: 102, logicalPid: 102, pgid: 100, sid: 100 })
    const rSlave = controller.openSlaveBySlot(reader, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    const p = makeParkHarness()
    expect(controller.read(reader, rSlave.endpointId, 16, false, p.park)).toEqual({
      kind: "parked",
    })
    expect(p.parked).toBe(true)

    // Force-retire child image holding the sole master -> master closes, SIGHUP+SIGCONT sent, parked reader wakes with -EIO!
    controller.retireImage(child.imageKey)
    expect(p.completed).toEqual({ result: -EIO, payload: undefined })
    expect(signals).toEqual([
      { kind: "leader", sid: 100, signal: Signal.SIGHUP },
      { kind: "leader", sid: 100, signal: Signal.SIGCONT },
    ])
    signals.length = 0
    controller.onSessionLeaderExit(parent.sid)
    controller.onSessionLeaderExit(parent.sid)
    expect(signals).toEqual([
      { kind: "group", sid: 100, pgid: 100, signal: Signal.SIGHUP },
      { kind: "group", sid: 100, pgid: 100, signal: Signal.SIGCONT },
    ])
    controller.dispose()
  })

  test("raw VTIME timers: VMIN=0,VTIME>0 immediate timeout and VMIN>0,VTIME>0 inter-byte timeout", () => {
    const { controller, timers, fireNextTimer } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)

    // VMIN=0, VTIME=2 (200ms)
    const t = createDefaultTermios()
    t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    t.cc[TermiosCC.VMIN] = 0
    t.cc[TermiosCC.VTIME] = 2
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, tb)
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)

    const p1 = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, p1.park)).toEqual({ kind: "parked" })
    expect(timers.size).toBe(1)
    expect(fireNextTimer()).toBe(true)
    expect(p1.completed).toEqual({ result: 0, payload: new Uint8Array(0) })

    // VMIN=4, VTIME=3 (300ms): timer does NOT start until first byte arrives!
    t.cc[TermiosCC.VMIN] = 4
    t.cc[TermiosCC.VTIME] = 3
    encodeTermios(t, tb)
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)

    const p2 = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, p2.park)).toEqual({ kind: "parked" })
    expect(timers.size).toBe(0)
    controller.write(c, m.endpointId, enc.encode("ab"), true)
    expect(p2.completed).toBeUndefined()
    expect(timers.size).toBe(1)
    expect(fireNextTimer()).toBe(true)
    expect(p2.completed?.result).toBe(2)
    expect(dec.decode(p2.completed?.payload)).toBe("ab")
    controller.dispose()
  })

  test("a raw read parked across the master's close keeps its bytes; later slave reads end with 0", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)
    const t = createDefaultTermios()
    t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    t.cc[TermiosCC.VMIN] = 5
    t.cc[TermiosCC.VTIME] = 0
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, tb)
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)

    const parked = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, parked.park)).toEqual({ kind: "parked" })
    controller.write(c, m.endpointId, enc.encode("ab"), true)
    expect(parked.completed).toBeUndefined()
    controller.closeHold(c.imageKey, m.endpointId)
    expect(parked.completed?.result).toBe(2)
    expect(dec.decode(parked.completed?.payload)).toBe("ab")

    const late = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, late.park)).toEqual({
      kind: "done",
      result: 0,
      payload: new Uint8Array(0),
    })
    expect(controller.read(c, s.endpointId, 16, true)).toEqual({
      kind: "done",
      result: 0,
      payload: new Uint8Array(0),
    })
    controller.dispose()
  })

  test("a hung-up slave refuses every ioctl with EIO, and TIOCSPGRP with ENOTTY", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, TtyOpenFlag.NOCTTY)
    controller.closeHold(c.imageKey, m.endpointId)
    const refusal = (request: number) => {
      try {
        controller.ioctl(c, s.endpointId, request, 0, new Uint8Array(TERMIOS_BYTES))
      } catch (e) {
        return (e as ProcessError).errno
      }
      return 0
    }
    expect(refusal(TtyIoctl.TCGETS)).toBe(EIO)
    expect(refusal(TtyIoctl.TIOCGWINSZ)).toBe(EIO)
    expect(refusal(TtyIoctl.TIOCSPGRP)).toBe(ENOTTY)
    controller.dispose()
  })

  test.each(["unread", "stopped"])("a drain does not wait for %s output", (output) => {
    const { controller, c, m, s, t, apply, input } = flowPair()
    const empty = new Uint8Array(0)
    controller.write(c, s.endpointId, enc.encode("out"), true)
    if (output === "stopped") input("\x13")
    for (const end of [m, s]) {
      expect(controller.ioctl(c, end.endpointId, TtyIoctl.TCSBRK, 1, empty)).toEqual({
        kind: "done",
        result: 0,
      })
    }
    for (const end of [m, s]) {
      for (const request of [TtyIoctl.TCSETSW, TtyIoctl.TCSETSF]) {
        t.lflag ^= TermiosLFlag.ICANON
        expect(apply(request, end)).toEqual({ kind: "done", result: 0 })
        const now = controller.ioctl(c, s.endpointId, TtyIoctl.TCGETS, 0, empty)
        expect(now.kind === "done" && decodeTermios(now.payload!).lflag).toBe(t.lflag)
      }
    }
    if (output === "stopped") input("\x11")
    expect(controller.read(c, m.endpointId, 8, true)).toMatchObject({
      payload: enc.encode("out"),
    })
    controller.dispose()
  })

  const waitingSetters = [
    { name: "TCSETSW", request: TtyIoctl.TCSETSW, left: 6 },
    { name: "TCSETSF", request: TtyIoctl.TCSETSF, left: 0 },
  ]
  const ends = [{ end: "master" }, { end: "slave" }] as const
  const setterCases = waitingSetters.flatMap((setter) =>
    ends.map(({ end }) => ({ ...setter, end })),
  )

  /** The output is full, a newline waits for room, and ONLCR is about to go. */
  function blockedNewline(hooks?: ControllerHooks) {
    const pair = flowPair(hooks)
    const { controller, c, s, t, apply, parkWrite } = pair
    t.oflag |= TermiosOFlag.OPOST | TermiosOFlag.ONLCR
    t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    apply(TtyIoctl.TCSETS)
    controller.write(c, s.endpointId, new Uint8Array(TTY_OUTPUT_CAP).fill(0x78), true)
    const newline = parkWrite("\n")
    t.oflag &= ~TermiosOFlag.ONLCR
    return { ...pair, newline }
  }

  test.each(setterCases)(
    "$name on the $end waits for a blocked write, which keeps its settings",
    ({ request, end, left }) => {
      const { controller, c, m, s, t, apply, input, newline } = blockedNewline()
      const ioctl = (what: number) =>
        controller.ioctl(c, s.endpointId, what, 0, new Uint8Array(0)) as { payload: Uint8Array }
      const setter = makeParkHarness()
      input("old")
      expect(apply(request, end === "master" ? m : s, setter.park)).toEqual({ kind: "parked" })
      input("new")
      expect(setter.completed).toBeUndefined()
      expect(u32(ioctl(TtyIoctl.FIONREAD).payload)).toBe(6)
      controller.read(c, m.endpointId, TTY_OUTPUT_CAP, true)
      expect(newline.completed?.result).toBe(1)
      expect(setter.completed?.result).toBe(0)
      expect(decodeTermios(ioctl(TtyIoctl.TCGETS).payload).oflag).toBe(t.oflag)
      expect(controller.read(c, m.endpointId, 8, true)).toMatchObject({
        payload: enc.encode("\r\n"),
      })
      expect(u32(ioctl(TtyIoctl.FIONREAD).payload)).toBe(left)
      controller.dispose()
    },
  )

  test("TCSETS does not wait for a blocked write", () => {
    const { controller, c, m, apply, newline } = blockedNewline()
    expect(apply(TtyIoctl.TCSETS)).toEqual({ kind: "done", result: 0 })
    controller.read(c, m.endpointId, TTY_OUTPUT_CAP, true)
    expect(newline.completed?.result).toBe(1)
    expect(controller.read(c, m.endpointId, 8, true)).toMatchObject({ payload: enc.encode("\n") })
    controller.dispose()
  })

  test.each(["interrupted", "killed"])("a setter goes on once the writer is %s", (how) => {
    const { controller, c, s, t, apply } = flowPair()
    const child = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101 })
    controller.openSlaveBySlot(child, s.slot, s.generation, TtyOpenFlag.NOCTTY)
    controller.write(c, s.endpointId, new Uint8Array(TTY_OUTPUT_CAP).fill(0x78), true)
    const writer = makeParkHarness()
    let cancelled = false
    const park = { ...writer.park, isCancelled: () => cancelled }
    expect(controller.write(child, s.endpointId, enc.encode("w"), false, park).kind).toBe("parked")
    const setter = makeParkHarness()
    t.lflag &= ~TermiosLFlag.ICANON
    expect(apply(TtyIoctl.TCSETSW, s, setter.park)).toEqual({ kind: "parked" })
    if (how === "killed") controller.cancelImageWaiters(child.imageKey)
    if (how === "interrupted") {
      cancelled = true
      controller.pruneCancelledWaiters()
    }
    expect(setter.completed?.result).toBe(0)
    expect(writer.completed).toBeUndefined()
    expect(controller.parkedWaiterCount).toBe(0)
    controller.dispose()
  })

  test.each(["during a pass", "before the second setter"])(
    "setters keep their order when the writer is cancelled %s",
    (when) => {
      const { controller, c, s, t, apply, input } = flowPair()
      const child = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101 })
      controller.openSlaveBySlot(child, s.slot, s.generation, TtyOpenFlag.NOCTTY)
      input("\x13")
      let cancelled = false
      // During a pass, each setter asks once whether the writer is still there.
      let asked = Number.POSITIVE_INFINITY
      const park: TtyParkContext = {
        ...makeParkHarness().park,
        isCancelled: () => cancelled || --asked < 0,
      }
      expect(controller.write(child, s.endpointId, enc.encode("w"), false, park).kind).toBe(
        "parked",
      )
      const order: string[] = []
      const set = (name: string) => {
        const setter = makeParkHarness()
        const complete = () => order.push(name)
        expect(apply(TtyIoctl.TCSETSW, s, { ...setter.park, complete })).toEqual({ kind: "parked" })
      }
      t.oflag &= ~TermiosOFlag.ONLCR
      set("off")
      if (when === "before the second setter") cancelled = true
      t.oflag |= TermiosOFlag.ONLCR
      set("on")
      if (when === "during a pass") {
        // The writer's own turn and the first setter still see it. The second one does not.
        asked = 2
        controller.closeHold(child.holder, s.endpointId)
        expect(asked).toBeLessThan(0)
        cancelled = true
      }
      controller.pruneCancelledWaiters()
      expect(order).toEqual(["off", "on"])
      const now = controller.ioctl(c, s.endpointId, TtyIoctl.TCGETS, 0, new Uint8Array(0))
      expect(now.kind === "done" && decodeTermios(now.payload!).oflag).toBe(t.oflag)
      controller.dispose()
    },
  )

  test("a stopped setter that continues after the master closed still gets its reply", () => {
    let stopped = false
    const { controller, c, m, apply, newline } = blockedNewline({ isCallerStopped: () => stopped })
    const setter = makeParkHarness()
    expect(apply(TtyIoctl.TCSETSW, undefined, setter.park)).toEqual({ kind: "parked" })
    stopped = true
    controller.closeHold(c.holder, m.endpointId)
    expect(setter.completed).toBeUndefined()
    stopped = false
    controller.onProcessContinued(c.logicalPid, new Set())
    expect(newline.completed?.result).toBe(-EIO)
    expect(setter.completed?.result).toBe(0)
    expect(controller.parkedWaiterCount).toBe(0)
    controller.dispose()
  })

  test("a waiting setter that moved to another session changes nothing", () => {
    let sid = 100
    const { controller, c, m, s, t, apply, newline } = blockedNewline({
      resolveCaller: () => makeCaller({ sid }),
    })
    const setter = makeParkHarness()
    expect(apply(TtyIoctl.TCSETSW, m, setter.park)).toEqual({ kind: "parked" })
    sid = 200
    controller.read(c, m.endpointId, TTY_OUTPUT_CAP, true)
    expect(newline.completed).toBeDefined()
    expect(setter.completed?.result).toBe(-EPERM)
    const now = controller.ioctl(c, s.endpointId, TtyIoctl.TCGETS, 0, new Uint8Array(0))
    expect(now.kind === "done" && decodeTermios(now.payload!).oflag).not.toBe(t.oflag)
    controller.dispose()
  })
})

describe("ProcessABI TTY imports & OwnerRequestLane cancellation", () => {
  test("ProcessABI tty_openpt, tty_open_peer, tty_ioctl (including TIOCGPTPEER, EFAULT, ENOTTY, EBADF)", () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller()
    const { abi, memory, descriptors } = createDirectAbi(controller, tableBuf, c)
    const view = new DataView(memory.buffer)
    const bytes = new Uint8Array(memory.buffer)

    // Out-of-bounds out_fd -> -EFAULT (-21)
    expect(abi.imports.tty_openpt!(0, memory.buffer.byteLength - 2)).toBe(-21)
    // Invalid flags -> -EINVAL
    expect(abi.imports.tty_openpt!(0x100, 1024)).toBe(-EINVAL)

    // Open master with CLOEXEC
    expect(abi.imports.tty_openpt!(TtyOpenFlag.CLOEXEC, 1024)).toBe(0)
    const masterFd = view.getUint32(1024, true)
    expect(descriptors.closeOnExec(masterFd)).toBe(true)
    expect(abi.imports.fd_kind!(masterFd)).toBe(2) // terminal

    // Locked peer fails EIO
    expect(abi.imports.tty_open_peer!(masterFd, 0, 1028)).toBe(-EIO)
    view.setInt32(1032, -1, true)
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTLCK, 1032)).toBe(0)
    expect(view.getInt32(1032, true)).toBe(1)

    // Unlock via TIOCSPTLCK(0)
    view.setInt32(1032, 0, true)
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCSPTLCK, 1032)).toBe(0)

    // TIOCGPTPEER returns the new slave fd directly!
    const slaveFd = abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTPEER, TtyOpenFlag.NONBLOCK)
    expect(slaveFd).toBeGreaterThan(masterFd)
    expect(descriptors.closeOnExec(slaveFd)).toBe(false)

    // TIOCSWINSZ / TIOCGWINSZ round-trip including xpixel/ypixel
    encodeWinsize({ rows: 50, cols: 160, xpixel: 1280, ypixel: 800 }, bytes.subarray(2000, 2008))
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCSWINSZ, 2000)).toBe(0)
    expect(abi.imports.tty_ioctl!(slaveFd, TtyIoctl.TIOCGWINSZ, 2016)).toBe(0)
    expect(decodeWinsize(bytes.subarray(2016, 2024))).toEqual({
      rows: 50,
      cols: 160,
      xpixel: 1280,
      ypixel: 800,
    })

    // TIOCGPTLCK reports the unlocked pair; a slave has no lock to report
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTLCK, 2032)).toBe(0)
    expect(view.getUint32(2032, true)).toBe(0)
    expect(abi.imports.tty_ioctl!(slaveFd, TtyIoctl.TIOCGPTLCK, 2032)).toBe(-ENOTTY)

    // TIOCGPTN returns slot 0
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTN, 2032)).toBe(0)
    expect(view.getUint32(2032, true)).toBe(0)

    // TCGETS / TCSETS
    expect(abi.imports.tty_ioctl!(slaveFd, TtyIoctl.TCGETS, 2100)).toBe(0)
    const t = decodeTermios(bytes.subarray(2100, 2100 + TERMIOS_BYTES))
    expect(t.lflag & TermiosLFlag.ICANON).toBe(TermiosLFlag.ICANON)

    // Non-TTY pipe returns -ENOTTY, closed fd returns -EBADF
    expect(abi.imports.pipe!(2200)).toBe(0)
    const pipeFd = view.getUint32(2200, true)
    expect(abi.imports.tty_ioctl!(pipeFd, TtyIoctl.TCGETS, 2100)).toBe(-ENOTTY)
    expect(abi.imports.tty_ioctl!(999, TtyIoctl.TCGETS, 2100)).toBe(-EBADF)
    expect(abi.imports.tty_ioctl!(masterFd, 0xdeadbeef, 0)).toBe(-ENOTTY)

    descriptors.dispose()
    controller.dispose()
  })

  test("OwnerRequestLane PARKED cancel winning (EINTR + no queue mutation + lane reuse) and losing (returns completed reply)", () => {
    const area = allocateOwnerRequestArea()
    const doorbell = new SharedArrayBuffer(8)
    const fault = new SharedArrayBuffer(4)
    const guest = new OwnerRequestLane(area, doorbell)
    const owner = new OwnerLaneView(area)

    // Case 1: guest cancels PARKED request and wins -> owner claimParked returns false, lane immediately reusable!
    const id1 = guest.publish(encodeOwnerTtyRead(1, 16, TtyWait.BLOCK))
    const copy1 = owner.claim()
    expect(copy1 && "body" in copy1 && copy1.id).toBe(id1)
    expect(owner.park(id1)).toBe(true)
    expect(guest.cancel(id1)).toBe(true)
    expect(owner.claimParked(id1)).toBe(false)

    // Lane is immediately reusable for id2!
    const id2 = guest.publish(encodeOwnerTtyWrite(1, enc.encode("hi"), TtyWait.NONBLOCK))
    expect(id2).toBe(id1 + 1)
    const copy2 = owner.claim()
    expect(copy2 && "body" in copy2 && copy2.id).toBe(id2)
    owner.complete(id2, 2, new Uint8Array(0))
    expect(guest.result(id2)).toBe(2)

    // Case 2: owner wins claimParked (PARKED -> CLAIMED) before guest cancels -> cancel returns false and guest reads completed payload!
    const id3 = guest.publish(encodeOwnerTtyRead(1, 16, TtyWait.BLOCK))
    expect(owner.claim()).toBeDefined()
    expect(owner.park(id3)).toBe(true)
    expect(owner.claimParked(id3)).toBe(true)
    expect(guest.cancel(id3)).toBe(false)
    owner.complete(id3, 4, enc.encode("kept"))
    expect(guest.result(id3)).toBe(4)
    expect(dec.decode(guest.reply(id3))).toBe("kept")

    // Case 3: runOwnerTtyLaneBlocking with pending signal cancels PENDING cleanly and throws EINTR!
    const transport = createWorkerProcessTransport({ capacity: 4 })
    const state = workerProcessState(transport)
    setSignalDisposition(state.signals.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
    controlStore(
      state.signals.signalState,
      Signal.SIGINT,
      SignalDisposition.HANDLE | SIGNAL_PENDING,
    )
    controlStore(state.signals.interrupt, 0, 1)
    try {
      runOwnerTtyLaneBlocking(
        {
          owner: {
            lane: area.lane,
            body: area.body,
            doorbell,
            fault,
            attachments: { postMessage() {} },
          },
          lane: guest,
          admission: state.imageAdmission,
          generation: transport.generation,
          wake: state.wake,
          signals: state.signals,
          checkAlive() {},
          signalClaim: SignalClaim.MAIN,
        },
        encodeOwnerTtyRead(1, 16, TtyWait.BLOCK),
        true,
      )
      throw new Error("expected EINTR")
    } catch (e) {
      expect(e).toBeInstanceOf(ProcessError)
      expect((e as ProcessError).errno).toBe(EINTR)
    }
    // Lane is STILL clean and reusable after EINTR!
    expect(() => guest.checkIdle()).not.toThrow()
    void SIGNAL_BLOCKED
  })

  test("ProcessOwnerService end-to-end TTY lane open/unlock/peer/read/write/ioctl/close and malformed request safety", async () => {
    const errors: unknown[] = []
    const service = new ProcessOwnerService({
      postMessage(message: OwnerPageMessage) {
        if (message.type === "fault") errors.push(new Error(message.message))
      },
    })
    const doorbell = new SharedArrayBuffer(8)
    const root = createWorkerProcessTransport({ capacity: 4 })
    const registry = new PipePublicationRegistry({ processCapacity: 4, cellsPerProcess: 4 })
    const ttyTable = allocateTtyTable()
    const vfsAllocator = new SharedArrayBuffer(8)
    service.handle({ type: "doorbell", doorbell, bootEpochNs: bootEpochNs() })
    service.handle({
      type: "root",
      key: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      contextKey: 0,
      identity: root.identity,
      pipeRegistry: registry.handle(),
      ttyTable,
      vfsAllocator,
    })
    const area = allocateOwnerRequestArea()
    service.handle({
      type: "image",
      key: 2,
      root: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      generation: root.generation,
      contextKey: 1,
      caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
      lane: area.lane,
      body: area.body,
    })
    try {
      const lane = new OwnerRequestLane(area, doorbell)

      const call = async (body: Uint8Array) => {
        const id = lane.publish(body)
        const deadline = performance.now() + 2000
        while (lane.result(id) === undefined && performance.now() < deadline) await Bun.sleep(1)
        const result = lane.result(id)
        expect(result).toBeDefined()
        return { result: result!, payload: lane.reply(id) }
      }

      const row = () => captureProcRow(root.directory, root.pid)!
      expect(row().ttySlot).toBeUndefined()
      // No controlling terminal yet -> /dev/tty open returns -ENXIO
      expect((await call(encodeOwnerTtyOpenCtty(0))).result).toBe(-ENXIO)

      // Open master
      const opened = await call(encodeOwnerTtyOpenpt(0))
      expect(opened.result).toBe(0)
      const master = decodeTtyEndpointReply(opened.payload)
      expect(master.role).toBe("master")

      // Unlock + open slave by checked (slot, generation) with O_NOCTTY
      expect(
        (
          await call(
            encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
          )
        ).result,
      ).toBe(0)
      expect(
        (
          await call(
            encodeOwnerTtyOpenSlave(master.slot, master.generation + 1, TtyOpenFlag.NOCTTY),
          )
        ).result,
      ).toBe(-ENOENT)
      const bySlotReply = await call(
        encodeOwnerTtyOpenSlave(master.slot, master.generation, TtyOpenFlag.NOCTTY),
      )
      expect(bySlotReply.result).toBe(0)
      const slaveBySlot = decodeTtyEndpointReply(bySlotReply.payload)
      expect(slaveBySlot.role).toBe("slave")
      expect(slaveBySlot.slot).toBe(master.slot)
      expect(slaveBySlot.generation).toBe(master.generation)
      // The owner serves chmod of the slave and publishes the mode devfs reads.
      expect(
        (await call(encodeOwnerTtySetMode(master.slot, master.generation, 0o600))).result,
      ).toBe(0)
      expect(new TtyTableView(ttyTable).readSlot(master.slot).mode).toBe(0o600)
      expect(
        (await call(encodeOwnerTtySetMode(master.slot, master.generation + 1, 0o600))).result,
      ).toBe(-ENOENT)
      // O_NOCTTY kept the session without a controlling terminal
      expect((await call(encodeOwnerTtyOpenCtty(0))).result).toBe(-ENXIO)

      expect(row().ttySlot).toBeUndefined()
      // Open peer without O_NOCTTY -> acquires controlling terminal -> TTY_OPEN_CTTY succeeds
      const peerReply = await call(encodeOwnerTtyOpenPeer(master.endpointId, 0))
      expect(peerReply.result).toBe(0)
      const slave = decodeTtyEndpointReply(peerReply.payload)
      expect(slave.role).toBe("slave")
      const cttyReply = await call(encodeOwnerTtyOpenCtty(0))
      expect(cttyReply.result).toBe(0)
      const ctty = decodeTtyEndpointReply(cttyReply.payload)
      expect(ctty.role).toBe("slave")
      expect(ctty.viaCtty).toBe(true)
      expect(ctty.slot).toBe(master.slot)
      expect(row().ttySlot).toBe(master.slot)
      expect(ctty.generation).toBe(master.generation)

      // Write from master -> read from slave + echo on master
      expect(
        (await call(encodeOwnerTtyWrite(master.endpointId, enc.encode("hi\n"), TtyWait.NONBLOCK)))
          .result,
      ).toBe(3)
      const sr = await call(encodeOwnerTtyRead(slave.endpointId, 32, TtyWait.NONBLOCK))
      expect(sr.result).toBe(3)
      expect(dec.decode(sr.payload)).toBe("hi\n")
      const mr = await call(encodeOwnerTtyRead(master.endpointId, 32, TtyWait.NONBLOCK))
      expect(dec.decode(mr.payload)).toBe("hi\r\n")

      // Malformed / stale endpointId returns -EBADF without faulting the owner!
      expect((await call(encodeOwnerTtyRead(99999, 16, TtyWait.NONBLOCK))).result).toBe(-EBADF)
      expect(
        (await call(encodeOwnerTtyIoctl(99999, TtyIoctl.TCGETS, 0, new Uint8Array(0)))).result,
      ).toBe(-EBADF)
      expect(errors).toEqual([])

      // Close all endpoints
      expect((await call(encodeOwnerTtyClose(ctty.endpointId))).result).toBe(0)
      expect((await call(encodeOwnerTtyClose(slaveBySlot.endpointId))).result).toBe(0)
      expect((await call(encodeOwnerTtyClose(slave.endpointId))).result).toBe(0)
      expect((await call(encodeOwnerTtyClose(master.endpointId))).result).toBe(0)
      expect(row().ttySlot).toBeUndefined()
      expect(errors).toEqual([])
    } finally {
      service.handle({ type: "retire-image", key: 2 })
      service.handle({ type: "release-root", key: 1 })
      service.stop()
    }
  })

  test("non-reentrant wakeWaiters: completing a parked write never drops a second image's parked canonical read", () => {
    const { controller } = makeController()
    const c1 = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const c2 = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 100, sid: 100 })

    const m = controller.openPtmx(c1, 0)
    controller.ioctl(c1, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s1 = controller.openPeerByMaster(c1, m.endpointId, 0)
    const s2 = controller.openSlaveBySlot(c2, m.slot, m.generation, TtyOpenFlag.NOCTTY)

    const next = createDefaultTermios()
    next.lflag &= ~TermiosLFlag.ECHO
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(next, tb)
    controller.ioctl(c1, s1.endpointId, TtyIoctl.TCSETS, 0, tb)

    // Fill the output so that the next write parks
    controller.write(c1, s1.endpointId, new Uint8Array(TTY_OUTPUT_CAP).fill(0x78), true)
    const writePark = makeParkHarness()
    expect(controller.write(c1, s1.endpointId, enc.encode("y"), false, writePark.park)).toEqual({
      kind: "parked",
    })

    // Park a canonical read from image 2 RIGHT AFTER the parked write
    const readPark = makeParkHarness()
    expect(controller.read(c2, s2.endpointId, 32, false, readPark.park)).toEqual({
      kind: "parked",
    })

    // Make room -> the write completes, and image 2's reader stays parked (not dropped!)
    expect(controller.read(c1, m.endpointId, 16, true)).toMatchObject({ kind: "done", result: 16 })
    expect(writePark.completed?.result).toBe(1)
    expect(readPark.completed).toBeUndefined()

    // Now write a full line -> image 2's parked read completes with "hello\n"!
    expect(controller.write(c1, m.endpointId, enc.encode("hello\n"), true)).toEqual({
      kind: "done",
      result: 6,
    })
    expect(readPark.completed?.result).toBe(6)
    expect(dec.decode(readPark.completed?.payload)).toBe("hello\n")
    controller.dispose()
  })

  test("session authorization separates foreign-session mutations and rejects hung-up TIOCSCTTY", () => {
    const liveCallers = new Map<number, TtyCaller>()
    const tableBuf = allocateTtyTable()
    const signals: { kind: string; sid: number; pgid?: number; signal: number }[] = []
    const host: TtyControllerHost = {
      signalGroup(sid, pgid, signal) {
        signals.push({ kind: "group", sid, pgid, signal })
      },
      signalSessionLeader(sid, signal) {
        signals.push({ kind: "leader", sid, signal })
      },
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      resolveCaller: (imageKey) => liveCallers.get(imageKey),
    }
    const controller = new TtyController(tableBuf, host)
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const child = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 101, sid: 100 })
    const foreign = makeCaller({ imageKey: 3, pid: 200, logicalPid: 200, pgid: 200, sid: 200 })
    liveCallers.set(1, leader)
    liveCallers.set(2, child)
    liveCallers.set(3, foreign)

    const m = controller.openPtmx(leader, 0)
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))

    // Unattached peer setup (O_NOCTTY when pair.sid === 0) succeeds!
    const unattached = controller.openPeerByMaster(leader, m.endpointId, TtyOpenFlag.NOCTTY)
    const ws = new Uint8Array(8)
    encodeWinsize({ rows: 30, cols: 100, xpixel: 10, ypixel: 20 }, ws)
    expect(controller.ioctl(leader, unattached.endpointId, TtyIoctl.TIOCSWINSZ, 0, ws)).toEqual({
      kind: "done",
      result: 0,
    })

    // Attach to session 100 -> pixel-only winsize change sends SIGWINCH
    expect(
      controller.ioctl(leader, unattached.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
    ).toEqual({ kind: "done", result: 0 })
    encodeWinsize({ rows: 30, cols: 100, xpixel: 999, ypixel: 20 }, ws)
    expect(controller.ioctl(leader, unattached.endpointId, TtyIoctl.TIOCSWINSZ, 0, ws)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(signals).toEqual([{ kind: "group", sid: 100, pgid: 100, signal: Signal.SIGWINCH }])

    // Foreign-session slave opened with O_NOCTTY is rejected with EPERM on mutations!
    const fSlave = controller.openSlaveBySlot(foreign, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(createDefaultTermios(), tb)
    for (const req of [
      () => controller.ioctl(foreign, fSlave.endpointId, TtyIoctl.TCSETS, 0, tb),
      () => controller.ioctl(foreign, fSlave.endpointId, TtyIoctl.TIOCSWINSZ, 0, ws),
      () =>
        controller.ioctl(
          foreign,
          fSlave.endpointId,
          TtyIoctl.TCFLSH,
          TtyFlushSelector.TCIFLUSH,
          new Uint8Array(0),
        ),
      () => controller.ioctl(foreign, fSlave.endpointId, TtyIoctl.TCSBRK, 0, new Uint8Array(0)),
    ]) {
      try {
        req()
        throw new Error("expected EPERM")
      } catch (e) {
        expect((e as ProcessError).errno).toBe(EPERM)
      }
    }

    // Parked foreground read rechecks foreground pgid when TIOCSPGRP moves foreground to child (101)!
    controller.onSpawnProcess(leader.logicalPid, child.logicalPid, false)
    const oldFgRead = makeParkHarness()
    expect(controller.read(leader, unattached.endpointId, 32, false, oldFgRead.park)).toEqual({
      kind: "parked",
    })
    expect(
      controller.ioctl(leader, unattached.endpointId, TtyIoctl.TIOCSPGRP, 101, new Uint8Array(0)),
    ).toEqual({ kind: "done", result: 0 })
    // Old foreground reader wakes with TTY_JOB_CONTROL_RETRY (-1024, after SIGTTIN) and does NOT consume input written for pgid 101!
    expect(oldFgRead.completed).toEqual({
      result: TTY_JOB_CONTROL_RETRY,
      payload: undefined,
    })
    expect(signals.at(-1)).toEqual({ kind: "group", sid: 100, pgid: 100, signal: Signal.SIGTTIN })
    expect(controller.write(leader, m.endpointId, enc.encode("for-child\n"), true)).toEqual({
      kind: "done",
      result: 10,
    })
    const childSlave = controller.openSlaveBySlot(child, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    const childRead = controller.read(child, childSlave.endpointId, 32, true)
    expect(childRead.kind).toBe("done")
    expect(childRead.kind === "done" && dec.decode(childRead.payload)).toBe("for-child\n")

    // Closing master -> hung-up slave is rejected by TIOCSCTTY with EIO and does not block acquiring a live terminal!
    controller.closeHold(leader.imageKey, m.endpointId)
    try {
      controller.ioctl(foreign, fSlave.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0))
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    expect(controller.controllingSlotOf(foreign.logicalPid)).toBeUndefined()
    const mLive = controller.openPtmx(foreign, 0)
    controller.ioctl(foreign, mLive.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const sLive = controller.openPeerByMaster(foreign, mLive.endpointId, 0)
    expect(controller.controllingSlotOf(foreign.logicalPid)).toBe(sLive.slot)
    controller.dispose()
  })

  const openRawPair = (
    controller: TtyController,
    caller: TtyCaller,
    vmin: number,
    vtime: number,
  ) => {
    const m = controller.openPtmx(caller, 0)
    controller.ioctl(caller, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(caller, m.endpointId, 0)
    const raw = createDefaultTermios()
    raw.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    raw.cc[TermiosCC.VMIN] = vmin
    raw.cc[TermiosCC.VTIME] = vtime
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(raw, tb)
    controller.ioctl(caller, s.endpointId, TtyIoctl.TCSETS, 0, tb)
    return { m, s }
  }

  test("unrelated slave output does not restart raw inter-byte VTIME timer, and termios change invalidates old timer", () => {
    let nextTimerId = 1
    const timers = new Map<number, () => void>()
    const cleared: number[] = []
    const tableBuf = allocateTtyTable()
    const controller = new TtyController(tableBuf, {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      setTimeout: (cb) => {
        const id = nextTimerId++
        timers.set(id, cb)
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (handle) => {
        const id = handle as unknown as number
        cleared.push(id)
        timers.delete(id)
      },
    })
    const c = makeCaller()
    const { m, s } = openRawPair(controller, c, 4, 2)

    const p = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, p.park)).toEqual({ kind: "parked" })
    expect(timers.size).toBe(0)

    // First input byte arms timer #1
    controller.write(c, m.endpointId, enc.encode("a"), true)
    expect(Array.from(timers.keys())).toEqual([1])

    // Unrelated slave output write must NOT clear or rearm timer #1!
    controller.write(c, s.endpointId, enc.encode("output"), true)
    expect(Array.from(timers.keys())).toEqual([1])
    expect(cleared).toEqual([])

    // Second input byte resets inter-byte timer (#1 cleared -> #2 armed)
    controller.write(c, m.endpointId, enc.encode("b"), true)
    expect(Array.from(timers.keys())).toEqual([2])
    expect(cleared).toEqual([1])

    // Changing termios back to canonical invalidates timer #2 immediately
    const canon = createDefaultTermios()
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(canon, tb)
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)
    expect(timers.size).toBe(0)
    expect(cleared).toEqual([1, 2])
    controller.dispose()
  })

  test("failed fdflags allocation leaves no leaked slot or ctty, and ordinary 64 KiB writes succeed as partial writes", () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller()
    const view = new TtyTableView(tableBuf)

    // Transport whose allocator always refuses control memory
    const failingTransport = createOwnerTtyTransport(
      view,
      (body) => {
        // Should NEVER be reached because fdflags pre-allocates before sending open!
        void body
        throw new Error("owner should not be called when fdflags allocation fails")
      },
      () => {
        throw new RangeError("control budget exhausted")
      },
    )
    expect(() => failingTransport.openpt(0)).toThrow(RangeError)
    expect(controller.liveCount).toBe(0)
    expect(controller.controllingSlotOf(c.logicalPid)).toBeUndefined()

    // Ordinary 64 KiB write through TtyEndpoint caps cleanly at TTY_WRITE_MAX_BYTES (65525)
    const { descriptors, abi } = createDirectAbi(controller, tableBuf, c)
    const okMem = abi.imports.tty_openpt!(0, 1024)
    expect(okMem).toBe(0)
    const mFd = 0 // first added fd in fresh DescriptorTable
    const mEntry = descriptors.get(mFd)!
    const master = mEntry.resource as TtyEndpoint
    expect(master.ioctl(TtyIoctl.TIOCSPTLCK, 0).result).toBe(0)
    const peerReply = master.ioctl(TtyIoctl.TIOCGPTPEER, 0)
    expect(peerReply.result).toBe(0)
    const slave = master.wrapPeer(decodeTtyEndpointReply(peerReply.payload), 0)

    // Write 65,536 bytes (full 64 KiB) to slave -> returns partial write of 65,525 bytes (not -E2BIG!)
    const big = new Uint8Array(65_536).fill(0x5a)
    const written = slave.tryWrite([big])
    expect(written).toBe(TTY_WRITE_MAX_BYTES)
    expect(written).toBe(65_525)
    slave.close()
    descriptors.dispose()
    controller.dispose()
  })

  test("cancelled parked write is pruned immediately without waiting for I/O readiness", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)

    // Fill output queue so slave write parks with a copied payload
    expect(controller.write(c, s.endpointId, new Uint8Array(65_536).fill(0x41), true)).toEqual({
      kind: "done",
      result: 65_536,
    })
    let cancelled = false
    const park: TtyParkContext = {
      onPark() {},
      tryClaim: () => !cancelled,
      complete() {},
      isCancelled: () => cancelled,
    }
    expect(controller.write(c, s.endpointId, new Uint8Array(4096).fill(0x42), false, park)).toEqual(
      {
        kind: "parked",
      },
    )
    expect(controller.parkedWaiterCount).toBe(1)

    cancelled = true
    controller.pruneCancelledWaiters()
    expect(controller.parkedWaiterCount).toBe(0)

    // Also prove CLAIMED -> PARKED signal race: first cancel sees CLAIMED (returns false),
    // owner transitions CLAIMED -> PARKED and bumps wake, second iteration cancels PARKED -> EINTR!
    const raceArea = allocateOwnerRequestArea()
    const raceDoorbell = new SharedArrayBuffer(8)
    const raceFault = new SharedArrayBuffer(4)
    const raceGuest = new OwnerRequestLane(raceArea, raceDoorbell)
    const raceOwner = new OwnerLaneView(raceArea)
    const raceTransport = createWorkerProcessTransport({ capacity: 4 })
    const raceState = workerProcessState(raceTransport)
    setSignalDisposition(raceState.signals.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
    controlStore(
      raceState.signals.signalState,
      Signal.SIGINT,
      SignalDisposition.HANDLE | SIGNAL_PENDING,
    )
    controlStore(raceState.signals.interrupt, 0, 1)

    let cancelCalls = 0
    const raceLane = {
      checkIdle: () => raceGuest.checkIdle(),
      publish: (body: Uint8Array) => {
        const id = raceGuest.publish(body)
        // Simulate owner immediately claiming PENDING -> CLAIMED before guest tries to cancel!
        expect(raceOwner.claim()).toBeDefined()
        return id
      },
      result: (id: number) => raceGuest.result(id),
      reply: (id: number) => raceGuest.reply(id),
      cancel: (id: number) => {
        cancelCalls++
        const ok = raceGuest.cancel(id)
        if (cancelCalls === 1) {
          // First cancel observed CLAIMED and returned false; now owner parks and bumps wake!
          expect(ok).toBe(false)
          expect(raceOwner.park(id)).toBe(true)
          Atomics.add(raceState.wake, 0, 1)
        }
        return ok
      },
      cancelParked: (id: number) => raceGuest.cancelParked(id),
    }
    try {
      runOwnerTtyLaneBlocking(
        {
          owner: {
            lane: raceArea.lane,
            body: raceArea.body,
            doorbell: raceDoorbell,
            fault: raceFault,
            attachments: { postMessage() {} },
          },
          lane: raceLane,
          admission: raceState.imageAdmission,
          generation: raceTransport.generation,
          wake: raceState.wake,
          signals: raceState.signals,
          checkAlive() {},
          signalClaim: SignalClaim.MAIN,
        },
        encodeOwnerTtyRead(1, 16, TtyWait.BLOCK),
        true,
      )
      throw new Error("expected EINTR")
    } catch (e) {
      expect(e).toBeInstanceOf(ProcessError)
      expect((e as ProcessError).errno).toBe(EINTR)
    }
    expect(cancelCalls).toBe(2)
    expect(raceOwner.claimParked(1)).toBe(false)
    controller.dispose()
  })

  test("DevfsDriver /dev/pts/N lookup and stat track live TtyTable generations and reject closed/stale slots", async () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller({ uid: 1000, gid: 1000 })
    const devfs = new DevfsDriver({ ttyTable: tableBuf })
    const ctx = { contextKey: 1, uid: 1000, gid: 1000, umask: 0o022 }
    const ptsDir = await devfs.lookup(ctx, devfs.rootInode, enc.encode("pts"))
    expect(ptsDir).toBeDefined()

    // Before open -> ENOENT (undefined lookup)
    expect(await devfs.lookup(ctx, ptsDir!.inode.ino, enc.encode("0"))).toBeUndefined()

    // Open slot 0 (generation 1) -> lookup & stat succeed with matching uid/gid/mode/deviceId
    const m1 = controller.openPtmx(c, 0)
    const hit1 = await devfs.lookup(ctx, ptsDir!.inode.ino, enc.encode("0"))
    expect(hit1).toBeDefined()
    const st1 = await devfs.getattr(ctx, hit1!.inode.ino)
    expect(st1.kind).toBe("device")
    expect(st1.uid).toBe(1000)
    expect(st1.gid).toBe(TTY_GROUP_ID)
    expect(st1.mode).toBe(0o620)
    expect(st1.deviceId).toBe("pts:0:1")
    expect(st1.rdev).toBe(136n << 8n)

    // Close master -> !openable -> lookup returns undefined and getattr on hit1 throws ENOENT
    controller.closeHold(c.imageKey, m1.endpointId)
    expect(await devfs.lookup(ctx, ptsDir!.inode.ino, enc.encode("0"))).toBeUndefined()
    await expect(devfs.getattr(ctx, hit1!.inode.ino)).rejects.toThrow(VfsErrnoError)
    try {
      await devfs.getattr(ctx, hit1!.inode.ino)
    } catch (e) {
      expect((e as VfsErrnoError).errno).toBe(Errno.ENOENT)
    }

    // Reuse slot 0 (generation 2) -> stale hit1 still fails ENOENT, fresh lookup gets pts:0:2
    const m2 = controller.openPtmx(c, 0)
    expect(m2.generation).toBe(2)
    await expect(devfs.getattr(ctx, hit1!.inode.ino)).rejects.toThrow(VfsErrnoError)
    const hit2 = await devfs.lookup(ctx, ptsDir!.inode.ino, enc.encode("0"))
    expect((await devfs.getattr(ctx, hit2!.inode.ino)).deviceId).toBe("pts:0:2")
    controller.dispose()
  })

  test("DevfsDriver lists /dev/pts like devpts: ptmx clone node plus every named slave, locked ones included", async () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller()
    const devfs = new DevfsDriver({ ttyTable: tableBuf })
    const ctx = { contextKey: 1, uid: 1000, gid: 1000, umask: 0o022 }
    const ptsDir = (await devfs.lookup(ctx, devfs.rootInode, enc.encode("pts")))!.inode.ino
    const list = async (limit = 256) => {
      const names: string[] = []
      let cursor: { handleId?: number; afterName?: Uint8Array } = {}
      for (;;) {
        const page = await devfs.readDirectory(ctx, ptsDir, cursor, limit)
        for (const entry of page.entries) names.push(dec.decode(entry.name))
        if (page.done) return names
        cursor = page.nextCursor!
      }
    }
    expect(await list()).toEqual(["ptmx"])

    const masters = Array.from({ length: 12 }, () => controller.openPtmx(c, 0))
    controller.ioctl(c, masters[1]!.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    controller.closeHold(c.imageKey, masters[3]!.endpointId)
    const expected = ["0", "1", "10", "11", "2", "4", "5", "6", "7", "8", "9", "ptmx"]
    expect(await list()).toEqual(expected)
    // Small pages resume by name and see the same byte-ordered listing.
    expect(await list(2)).toEqual(expected)

    // Each listed slave's inode is the one its lookup returns.
    const page = await devfs.readDirectory(ctx, ptsDir, {}, 256)
    for (const entry of page.entries) {
      const hit = await devfs.lookup(ctx, ptsDir, entry.name)
      expect(hit!.inode.ino).toBe(entry.ino)
      expect(hit!.inode.kind).toBe(entry.kind)
    }

    const clone = (await devfs.lookup(ctx, ptsDir, enc.encode("ptmx")))!.inode
    expect(clone).toMatchObject({ kind: "device", mode: 0, uid: 0, gid: 0, deviceId: "ptmx" })
    expect(clone.rdev).toBe(
      (
        await devfs.getattr(
          ctx,
          (await devfs.lookup(ctx, devfs.rootInode, enc.encode("ptmx")))!.inode.ino,
        )
      ).rdev,
    )
    expect(await devfs.getattr(ctx, clone.ino)).toMatchObject({ mode: 0, uid: 0, gid: 0 })
    for (const name of ["ptmx", "tty"]) {
      const node = (await devfs.lookup(ctx, devfs.rootInode, enc.encode(name)))!.inode
      expect(node).toMatchObject({ mode: 0o666, uid: 0, gid: TTY_GROUP_ID })
    }
    expect((await devfs.lookup(ctx, devfs.rootInode, enc.encode("null")))!.inode.gid).toBe(0)
    controller.dispose()
  })

  test("stale imageAdmission generation, invalid transfer adoption rejection, unsigned generations, and ID exhaustion", async () => {
    // 1. Unsigned u32 generation parity + exhaustion boundary
    const highBuf = allocateTtyTable()
    const highView = new TtyTableView(highBuf)
    const highCtrl = new TtyController(highBuf, {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      initialGeneration: 0x8000_0000,
    })
    const c = makeCaller()
    const highMaster = highCtrl.openPtmx(c, 0)
    expect(highMaster.generation).toBe(0x8000_0001)
    expect(highView.readSlot(0).generation).toBe(0x8000_0001)
    expect(highView.readiness(0, 0x8000_0001, "slave").hangup).toBe(false)
    highCtrl.dispose()

    const exhaustedEndpoints = new TtyController(allocateTtyTable(), {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      initialEndpointId: 0xffff_ffff,
    })
    try {
      exhaustedEndpoints.openPtmx(c, 0)
      throw new Error("expected ENOSPC")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(ENOSPC)
    }
    exhaustedEndpoints.dispose()

    const exhaustedGen = new TtyController(allocateTtyTable(), {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      initialGeneration: MAX_TTY_GENERATION,
    })
    try {
      exhaustedGen.openPtmx(c, 0)
      throw new Error("expected ENOSPC")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(ENOSPC)
    }
    exhaustedGen.dispose()

    // 2. ProcessOwnerService: stale imageAdmission rejected on TTY ops + invalid transfer fails image outcome
    const service = new ProcessOwnerService({ postMessage() {} })
    const doorbell = new SharedArrayBuffer(8)
    const root = createWorkerProcessTransport({ capacity: 4 })
    const registry = new PipePublicationRegistry({ processCapacity: 4, cellsPerProcess: 4 })
    const ttyTable = allocateTtyTable()
    service.handle({ type: "doorbell", doorbell, bootEpochNs: bootEpochNs() })
    service.handle({
      type: "root",
      key: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      contextKey: 0,
      identity: root.identity,
      pipeRegistry: registry.handle(),
      ttyTable,
      vfsAllocator: new SharedArrayBuffer(8),
    })
    const area1 = allocateOwnerRequestArea()
    service.handle({
      type: "image",
      key: 2,
      root: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      generation: root.generation,
      contextKey: 1,
      caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
      lane: area1.lane,
      body: area1.body,
    })
    try {
      const lane = new OwnerRequestLane(area1, doorbell)
      const call = async (body: Uint8Array) => {
        const id = lane.publish(body)
        const deadline = performance.now() + 2000
        while (lane.result(id) === undefined && performance.now() < deadline) await Bun.sleep(1)
        return lane.result(id)
      }
      // Advance imageAdmission past registered generation -> openpt and close return -ESRCH!
      const state = workerProcessState(root)
      controlStore(state.imageAdmission, 0, root.generation + 1)
      expect(await call(encodeOwnerTtyOpenpt(0))).toBe(-ESRCH)
      expect(await call(encodeOwnerTtyClose(1))).toBe(-ESRCH)

      // Registering an image with a bogus transferId fails its shared outcome cleanly!
      const badRoot = createWorkerProcessTransport({ capacity: 4 })
      service.handle({
        type: "root",
        key: 10,
        directory: badRoot.directory,
        slot: badRoot.slot,
        pid: badRoot.pid,
        contextKey: 0,
        identity: badRoot.identity,
        pipeRegistry: registry.handle(),
        ttyTable: allocateTtyTable(),
        vfsAllocator: new SharedArrayBuffer(8),
      })
      const area2 = allocateOwnerRequestArea()
      service.handle({
        type: "image",
        key: 11,
        root: 10,
        directory: badRoot.directory,
        slot: badRoot.slot,
        pid: badRoot.pid,
        generation: badRoot.generation,
        contextKey: 1,
        caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
        lane: area2.lane,
        body: area2.body,
        ttyTransfers: [999_999],
      })
      expect(readOutcome(workerProcessState(badRoot).signals.outcome)?.kind).toBe("start-failed")
      service.handle({ type: "release-root", key: 10 })
    } finally {
      service.handle({ type: "retire-image", key: 2 })
      service.handle({ type: "release-root", key: 1 })
      service.stop()
    }
  })

  test("a parked master sees only surviving echo and each accepted signal dispatches in order", () => {
    const { controller, table, signals } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    const empty = new Uint8Array(0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, empty)
    const s = controller.openPeerByMaster(c, m.endpointId, 0)
    const reader = makeParkHarness()
    expect(controller.read(c, m.endpointId, 2, false, reader.park)).toEqual({ kind: "parked" })
    const input = enc.encode("a\x03\x03b\x1c\x1aZ\n")
    expect(controller.write(c, m.endpointId, input, true)).toEqual({
      kind: "done",
      result: input.length,
    })
    expect(signals.map((event) => event.signal)).toEqual([
      Signal.SIGINT,
      Signal.SIGINT,
      Signal.SIGQUIT,
      Signal.SIGTSTP,
    ])
    expect(reader.completed).toEqual({ result: 2, payload: enc.encode("^Z") })
    expect(table.readiness(m.slot, m.generation, m.role)).toMatchObject({
      readable: true,
      nbytes: 3,
      poll: PollEvent.POLLIN | PollEvent.POLLOUT,
    })
    expect(controller.ioctl(c, m.endpointId, TtyIoctl.FIONREAD, 0, empty)).toEqual({
      kind: "done",
      result: 0,
      payload: Uint8Array.of(3, 0, 0, 0),
    })
    expect(controller.read(c, m.endpointId, 32, true)).toMatchObject({
      result: 3,
      payload: enc.encode("Z\r\n"),
    })
    expect(controller.read(c, s.endpointId, 32, true)).toMatchObject({
      result: 2,
      payload: enc.encode("Z\n"),
    })
    expect(table.readiness(m.slot, m.generation, m.role)).toMatchObject({
      readable: false,
      nbytes: 0,
      poll: PollEvent.POLLOUT,
    })
    controller.dispose()
  })

  test("a resumed signal precedes a parked slave writer", () => {
    const { controller, signals } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    const empty = new Uint8Array(0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, empty)
    const s = controller.openPeerByMaster(c, m.endpointId, 0)
    const fill = new Uint8Array(TTY_OUTPUT_CAP).fill(0x78)
    controller.write(c, s.endpointId, fill, true)
    const writer = makeParkHarness()
    expect(controller.write(c, s.endpointId, enc.encode("!"), false, writer.park)).toEqual({
      kind: "parked",
    })
    controller.write(c, m.endpointId, enc.encode("xx\x03"), true)
    expect(signals).toHaveLength(0)
    expect(controller.read(c, m.endpointId, TTY_OUTPUT_CAP, true)).toMatchObject({
      result: TTY_OUTPUT_CAP,
      payload: fill,
    })
    expect(signals.map((event) => event.signal)).toEqual([Signal.SIGINT])
    expect(writer.completed?.result).toBe(1)
    expect(controller.read(c, m.endpointId, 32, true)).toMatchObject({
      result: 3,
      payload: enc.encode("^C!"),
    })
    controller.dispose()
  })

  test("TCSETS, TCSETSW and TCSETSF commit cleanly with unread output, without duplicate SIGINT delivery", () => {
    const { controller, signals } = makeController()
    const c = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)

    // Fill output queue completely so echoing ^C stays buffered in masterIngress
    expect(controller.write(c, s.endpointId, new Uint8Array(65_536).fill(0x58), true)).toEqual({
      kind: "done",
      result: 65_536,
    })
    expect(controller.write(c, m.endpointId, new Uint8Array([0x03]), true)).toEqual({
      kind: "done",
      result: 1,
    })
    expect(signals).toEqual([])

    // Immediate TCSETS disables ECHO -> ^C commits inside setTermios and delivers SIGINT ONCE (not twice)
    const noEcho = createDefaultTermios()
    noEcho.lflag &= ~TermiosLFlag.ECHO
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(noEcho, tb)
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(signals).toEqual([{ kind: "group", sid: 100, pgid: 100, signal: Signal.SIGINT }])

    // TCSETSW delivers SIGINT once too
    signals.length = 0
    const withEcho = createDefaultTermios()
    encodeTermios(withEcho, tb)
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(controller.write(c, m.endpointId, new Uint8Array([0x03]), true)).toEqual({
      kind: "done",
      result: 1,
    })
    encodeTermios(noEcho, tb)
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETSW, 0, tb)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(signals).toEqual([{ kind: "group", sid: 100, pgid: 100, signal: Signal.SIGINT }])

    // TCSETSF discards unread canonical input
    signals.length = 0
    controller.read(c, m.endpointId, 65_536, true)
    expect(controller.write(c, m.endpointId, enc.encode("stale-line\n"), true)).toEqual({
      kind: "done",
      result: 11,
    })
    expect(controller.write(c, s.endpointId, enc.encode("pending-out"), true)).toEqual({
      kind: "done",
      result: 11,
    })
    encodeTermios(withEcho, tb)
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETSF, 0, tb)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(signals).toEqual([])
    // Unread canonical line was discarded by TCSETSF
    expect(controller.read(c, s.endpointId, 32, true)).toEqual({ kind: "done", result: -EAGAIN })
    controller.dispose()
  })

  test("flushed first byte resets stale VMIN>0/VTIME>0 inter-byte timer so next lone byte does not complete immediately", () => {
    const { controller, timers, fireNextTimer } = makeController()
    const c = makeCaller()
    const { m, s } = openRawPair(controller, c, 4, 2)

    const p = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, p.park)).toEqual({ kind: "parked" })
    // Send 1 byte -> arms inter-byte timer
    controller.write(c, m.endpointId, enc.encode("a"), true)
    expect(timers.size).toBe(1)

    // Flush input -> cancels stale inter-byte timer!
    controller.ioctl(c, s.endpointId, TtyIoctl.TCFLSH, TtyFlushSelector.TCIFLUSH, new Uint8Array(0))
    expect(timers.size).toBe(0)
    expect(p.completed).toBeUndefined()

    // Send 1 fresh lone byte -> must stay parked and start a fresh timer (not return immediately!)
    controller.write(c, m.endpointId, enc.encode("b"), true)
    expect(p.completed).toBeUndefined()
    expect(timers.size).toBe(1)

    // TCIOFLUSH also cancels the stale inter-byte timer!
    controller.ioctl(
      c,
      s.endpointId,
      TtyIoctl.TCFLSH,
      TtyFlushSelector.TCIOFLUSH,
      new Uint8Array(0),
    )
    expect(timers.size).toBe(0)
    expect(p.completed).toBeUndefined()

    // Fresh byte after TCIOFLUSH starts a fresh timer and completes only when that timer fires
    controller.write(c, m.endpointId, enc.encode("c"), true)
    expect(p.completed).toBeUndefined()
    expect(timers.size).toBe(1)
    expect(fireNextTimer()).toBe(true)
    expect(p.completed?.result).toBe(1)
    expect(dec.decode(p.completed?.payload)).toBe("c")
    controller.dispose()
  })

  test("foreign-session inherited master cannot mutate attached terminal attributes, while unattached setup and TIOCSPTLCK still work", () => {
    const { controller } = makeController()
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const foreign = makeCaller({ imageKey: 2, pid: 200, logicalPid: 200, pgid: 200, sid: 200 })

    const m = controller.openPtmx(leader, 0)
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    // Attach to session 100
    controller.openPeerByMaster(leader, m.endpointId, 0)

    // Transfer master to foreign session 200
    const tr = controller.retainTransfer(leader.imageKey, m.endpointId)
    const fm = controller.adoptTransfer(foreign.imageKey, tr.transferId)

    // Master-only lock ioctl still succeeds
    expect(
      controller.ioctl(foreign, fm.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
    ).toEqual({ kind: "done", result: 0 })

    // Attached-terminal attribute mutations through foreign master fail EPERM!
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(createDefaultTermios(), tb)
    const ws = new Uint8Array(8)
    encodeWinsize({ rows: 40, cols: 120, xpixel: 0, ypixel: 0 }, ws)
    for (const op of [
      () => controller.ioctl(foreign, fm.endpointId, TtyIoctl.TCSETS, 0, tb),
      () => controller.ioctl(foreign, fm.endpointId, TtyIoctl.TIOCSWINSZ, 0, ws),
      () =>
        controller.ioctl(
          foreign,
          fm.endpointId,
          TtyIoctl.TCFLSH,
          TtyFlushSelector.TCIFLUSH,
          new Uint8Array(0),
        ),
      () => controller.ioctl(foreign, fm.endpointId, TtyIoctl.TCSBRK, 0, new Uint8Array(0)),
      () => controller.ioctl(foreign, fm.endpointId, TtyIoctl.TCXONC, 0, new Uint8Array(0)),
    ]) {
      try {
        op()
        throw new Error("expected EPERM")
      } catch (e) {
        expect((e as ProcessError).errno).toBe(EPERM)
      }
    }
    controller.dispose()
  })

  test("failed descriptor install on tty_open_peer and TIOCGPTPEER never acquires ctty or leaks holds, and worker death before install reclaims holds", () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const { abi, descriptors } = createDirectAbi(controller, tableBuf, c)
    expect(abi.imports.tty_openpt!(0, 1024)).toBe(0)
    const masterFd = 0
    const view = new DataView(descriptors.get(masterFd) ? new ArrayBuffer(8) : new ArrayBuffer(8))
    void view
    const master = descriptors.get(masterFd)!.resource as TtyEndpoint
    expect(master.ioctl(TtyIoctl.TIOCSPTLCK, 0).result).toBe(0)

    // Inject failure into descriptors.add -> BOTH tty_open_peer and TIOCGPTPEER must fail without acquiring ctty!
    const origAdd = descriptors.add.bind(descriptors)
    descriptors.add = () => {
      throw new ProcessError(48, "injected ENOMEM")
    }
    // A slave hold released on failure leaves the master hung up; a leaked one would not.
    expect(abi.imports.tty_open_peer!(masterFd, 0, 1028)).toBe(-48)
    expect(controller.controllingSlotOf(c.logicalPid)).toBeUndefined()
    expect(master.readiness().hangup).toBe(true)
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTPEER, 0)).toBe(-48)
    expect(controller.controllingSlotOf(c.logicalPid)).toBeUndefined()
    expect(master.readiness().hangup).toBe(true)
    descriptors.add = origAdd

    // Death between peer open commit and descriptor install reclaims slave hold on retireImage (no ctty acquired)!
    const c2 = makeCaller({ imageKey: 2, pid: 200, logicalPid: 200, pgid: 200, sid: 200 })
    const m2 = controller.openPtmx(c2, 0)
    controller.ioctl(c2, m2.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const c3 = makeCaller({ imageKey: 3, pid: 300, logicalPid: 300, pgid: 300, sid: 300 })
    const tr = controller.retainTransfer(c2.imageKey, m2.endpointId)
    const m2InC3 = controller.adoptTransfer(c3.imageKey, tr.transferId)
    controller.openPeerByMaster(c3, m2InC3.endpointId, TtyOpenFlag.NOCTTY)
    // Slave is open now -> master is not hung up; c3 dies before installing descriptor or calling TIOCSCTTY
    expect(new TtyTableView(tableBuf).readSlot(m2.slot).master.hangup).toBe(false)
    controller.retireImage(c3.imageKey)
    expect(controller.controllingSlotOf(c3.logicalPid)).toBeUndefined()
    expect(new TtyTableView(tableBuf).readSlot(m2.slot).master.hangup).toBe(true)
    controller.retireImage(c2.imageKey)
    expect(controller.liveCount).toBe(1)
    expect(new TtyTableView(tableBuf).readSlot(m2.slot).live).toBe(false)
    descriptors.dispose()
    controller.dispose()
  })

  test("VfsKernelWorkerHost binds /dev/pts per root independently of parent exit and isolates two colliding roots", async () => {
    const host = new VfsKernelWorkerHost()
    try {
      await host.handleRequest({
        id: 1,
        type: "init",
        config: {
          mounts: [
            { at: "/", type: "tmpfs", createMountPoint: false },
            { at: "/dev", type: "devfs", createMountPoint: true },
          ],
        },
      })
      const tableA = allocateTtyTable()
      const tableB = allocateTtyTable()
      const ctrlA = new TtyController(tableA)
      const ctrlB = new TtyController(tableB)
      ctrlA.openPtmx(makeCaller({ imageKey: 1, uid: 1111, gid: 1111 }), 0)
      ctrlB.openPtmx(makeCaller({ imageKey: 2, uid: 2222, gid: 2222 }), 0)

      // Register Root A (pid 10), spawn intermediate parent (pid 11) -> grandchild (pid 12)
      await host.handleRequest({ id: 2, type: "setTtyTable", contextKey: 10, buffer: tableA })
      await host.handleRequest({ id: 3, type: "initProcessCwd", contextKey: 10, cwd: "/" })
      const epoch = 1
      const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
      Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, epoch)
      const laneId = 500
      const attached = await host.handleRequest({ id: 4, type: "attachAuthorityLane", laneId, sab })
      expect(attached.response.ok).toBe(true)
      const authority = new LaneKernel(sab, epoch)
      await authority.spawnFds(10, 11, [], { taskPid: 11 })
      await authority.spawnFds(11, 12, [], { taskPid: 12 })

      // Register Root B (pid 20) with colliding slot 0 / generation 1 (uid 2222)
      await host.handleRequest({ id: 6, type: "setTtyTable", contextKey: 20, buffer: tableB })
      await host.handleRequest({ id: 7, type: "initProcessCwd", contextKey: 20, cwd: "/" })

      // Exit intermediate parent (pid 11) in Root A!
      await host.handleRequest({ id: 8, type: "exitProcess", contextKey: 11 })

      const engine = (
        host as unknown as {
          engine: {
            statPath(
              p: Uint8Array,
              o: { caller: { contextKey: number; uid: number; gid: number; umask: number } },
            ): Promise<{ kind: string; uid: number; gid: number; ino: bigint }>
          }
        }
      ).engine
      const pts0 = enc.encode("/dev/pts/0")

      // Grandchild (pid 12) STILL resolves Root A's /dev/pts/0 (uid 1111) after parent 11 exited!
      const stA = await engine.statPath(pts0, {
        caller: { contextKey: 12, uid: 1111, gid: 1111, umask: 0o022 },
      })
      expect(stA.kind).toBe("device")
      expect(stA.uid).toBe(1111)
      expect(stA.gid).toBe(TTY_GROUP_ID)

      // Root B (pid 20) resolves Root B's /dev/pts/0 (uid 2222)!
      const stB = await engine.statPath(pts0, {
        caller: { contextKey: 20, uid: 2222, gid: 2222, umask: 0o022 },
      })
      expect(stB.kind).toBe("device")
      expect(stB.uid).toBe(2222)
      expect(stB.gid).toBe(TTY_GROUP_ID)

      // Unbound foreign pid (99) NEVER sees Root A or Root B's /dev/pts/0 (even if only 1 table exists)!
      await host.handleRequest({ id: 9, type: "setTtyTable", contextKey: 20, buffer: null })
      await expect(
        engine.statPath(pts0, { caller: { contextKey: 99, uid: 0, gid: 0, umask: 0o022 } }),
      ).rejects.toThrow(VfsErrnoError)

      ctrlA.dispose()
      ctrlB.dispose()
    } finally {
      await host.dispose()
    }
  })

  test("VfsKernelWorkerHost binds /dev/pts before stageContext actions, handles context-key parents, and cleans up on key retire, fork exit, fence, and staging failure", async () => {
    const host = new VfsKernelWorkerHost()
    const tableBuf = allocateTtyTable()
    const ctrl = new TtyController(tableBuf)
    ctrl.openPtmx(makeCaller({ imageKey: 1, uid: 1111, gid: 1111 }), 0)

    type HostInternals = {
      engine: {
        statPath(
          p: Uint8Array,
          o: { caller: { contextKey: number; uid: number; gid: number; umask: number } },
        ): Promise<{ kind: string; uid: number; gid: number }>
      }
      processTable: {
        getProcess(contextKey: number): { readonly contextKey: number } | undefined
      }
      supervisor: { readonly ownerEpoch: number }
      ttyTables: Map<number, unknown>
    }

    const internals = host as unknown as HostInternals
    const pts0 = enc.encode("/dev/pts/0")
    const statPts0 = (pid: number) =>
      internals.engine.statPath(pts0, {
        caller: { contextKey: pid, uid: 1111, gid: 1111, umask: 0o022 },
      })

    let authKernel: LaneKernel | undefined
    let nextId = 1
    try {
      await host.handleRequest({
        id: nextId++,
        type: "init",
        config: {
          mounts: [
            { at: "/", type: "tmpfs", createMountPoint: false },
            { at: "/dev", type: "devfs", createMountPoint: true },
          ],
        },
      })
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        contextKey: 10,
        buffer: tableBuf,
      })
      await host.handleRequest({
        id: nextId++,
        type: "initProcessCwd",
        contextKey: 10,
        cwd: "/",
        caller: { contextKey: 10, uid: 1111, gid: 1111, umask: 0o022 },
      })
      const rootContextKey = internals.processTable.getProcess(10)!.contextKey

      // Attach a real authority lane
      const authLaneId = 500
      const authSab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
      Atomics.store(new Int32Array(authSab), WORD_OWNER_EPOCH, internals.supervisor.ownerEpoch)
      await host.handleRequest({
        id: nextId++,
        type: "attachAuthorityLane",
        laneId: authLaneId,
        sab: authSab,
      })
      authKernel = new LaneKernel(authSab, internals.supervisor.ownerEpoch)

      // 1. Pre-action binding & rollback on failed stageContext:
      // Opening /dev/pts/0 with directory: true in a stage action must hit ENOTDIR (NOT ENOENT -> proves /dev/pts was ALREADY bound during staging!),
      // and the failed staging must immediately roll back ttyTables!
      let stageErr: unknown
      try {
        await authKernel.stageContext({
          parentContextKey: 10,
          childContextKey: 11,
          actions: [
            {
              kind: "open",
              targetFd: 4,
              path: "/dev/pts/0",
              options: { access: "read", directory: true },
              cloexec: false,
              nonBlock: false,
            },
          ],
        })
      } catch (err) {
        stageErr = err
      }
      expect(stageErr).toBeDefined()
      expect((stageErr as { errno?: number }).errno).toBe(ENOTDIR)
      expect(internals.ttyTables.has(11)).toBe(false)
      await expect(statPts0(11)).rejects.toThrow(VfsErrnoError)

      // 2. stageContext with parentContextKey over authority lane binds child immediately,
      // and retireStagedContext(contextKey) cleans up ttyTables + namespace (including idempotent repeat)!
      const stagedByKey = await authKernel.stageContext({
        parentContextKey: rootContextKey,
        childContextKey: 12,
      })
      expect(internals.ttyTables.has(12)).toBe(true)
      expect((await statPts0(12)).uid).toBe(1111)

      await authKernel.retireStagedContext(stagedByKey.childContextKey)
      expect(internals.ttyTables.has(12)).toBe(false)
      await expect(statPts0(12)).rejects.toThrow(VfsErrnoError)
      // Late / idempotent retireStagedContext stays clean
      await authKernel.retireStagedContext(stagedByKey.childContextKey)
      expect(internals.ttyTables.has(12)).toBe(false)

      // 3. An allocation fence must also release the staged tty table.
      const fenced = await authKernel.stageContext({
        parentContextKey: 10,
        childContextKey: 13,
      })
      expect(internals.ttyTables.has(13)).toBe(true)
      expect((await statPts0(13)).uid).toBe(1111)
      await authKernel.fenceContext(fenced.childContextKey)
      expect(internals.ttyTables.has(13)).toBe(false)
      await expect(statPts0(13)).rejects.toThrow(VfsErrnoError)

      // 4. Real fork child over authority lane: inherits /dev/pts, stages successor by fork child contextKey,
      // and cleans up on forkExitChild("exec-commit"), forkExitChild("exit"), and fenceSpawnLane!
      const guestLaneId = 600
      const guestSab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
      Atomics.store(new Int32Array(guestSab), WORD_OWNER_EPOCH, internals.supervisor.ownerEpoch)
      const ch = new MessageChannel()
      await host.handleRequest({
        id: nextId++,
        type: "attachLane",
        laneId: guestLaneId,
        sab: guestSab,
        doorbellPort: ch.port1,
        contextKey: 10,
        caller: { contextKey: 10, uid: 1111, gid: 1111, umask: 0o022 },
        generation: 1,
      })
      ch.port2.close()

      // 4a. forkEnterChild -> stageContext(parentContextKey = forkChildKey) -> forkExitChild("exec-commit")
      const forkKeyA = await authKernel.forkEnterChild(guestLaneId, 14, 14)
      expect(internals.ttyTables.has(14)).toBe(true)
      expect((await statPts0(14)).uid).toBe(1111)

      const forkStaged = await authKernel.stageContext({
        parentContextKey: forkKeyA,
        childContextKey: 15,
        sameTask: true,
      })
      expect(internals.ttyTables.has(15)).toBe(true)
      expect((await statPts0(15)).uid).toBe(1111)

      await authKernel.forkExitChild(guestLaneId, forkKeyA, "exec-commit")
      expect(internals.ttyTables.has(14)).toBe(false)
      await expect(statPts0(14)).rejects.toThrow(VfsErrnoError)
      // Idempotent second forkExitChild stays clean
      await authKernel.forkExitChild(guestLaneId, forkKeyA, "exec-commit")
      expect(internals.ttyTables.has(14)).toBe(false)
      // Retire the staged successor by key too
      await authKernel.retireStagedContext(forkStaged.childContextKey)
      expect(internals.ttyTables.has(15)).toBe(false)

      // 4b. forkEnterChild -> forkExitChild("exit")
      const forkKeyB = await authKernel.forkEnterChild(guestLaneId, 16, 16)
      expect(internals.ttyTables.has(16)).toBe(true)
      await authKernel.forkExitChild(guestLaneId, forkKeyB, "exit")
      expect(internals.ttyTables.has(16)).toBe(false)
      await expect(statPts0(16)).rejects.toThrow(VfsErrnoError)

      // 4c. forkEnterChild + staged pending record swept by fenceSpawnLane(authLaneId)
      await authKernel.forkEnterChild(guestLaneId, 17, 17)
      await authKernel.stageContext({ parentContextKey: 10, childContextKey: 18 })
      expect(internals.ttyTables.has(17)).toBe(true)
      expect(internals.ttyTables.has(18)).toBe(true)
      await host.handleRequest({ id: nextId++, type: "fenceSpawnLane", laneId: authLaneId })
      expect(internals.ttyTables.has(17)).toBe(false)
      expect(internals.ttyTables.has(18)).toBe(false)
      await expect(statPts0(17)).rejects.toThrow(VfsErrnoError)
      await expect(statPts0(18)).rejects.toThrow(VfsErrnoError)

      // 5. Speculative context discard (failed initProcessCwd AND rollbackProcessCwd) retires ttyTables
      // so reusing the same PID without registering a table never exposes the discarded root's /dev/pts!
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        contextKey: 40,
        buffer: tableBuf,
      })
      const failedInit = await host.handleRequest({
        id: nextId++,
        type: "initProcessCwd",
        contextKey: 40,
        cwd: "/missing",
      })
      expect(failedInit.response.ok).toBe(false)
      expect(internals.ttyTables.has(40)).toBe(false)
      await host.handleRequest({ id: nextId++, type: "initProcessCwd", contextKey: 40, cwd: "/" })
      await expect(statPts0(40)).rejects.toThrow(VfsErrnoError)
      await host.handleRequest({ id: nextId++, type: "exitProcess", contextKey: 40 })

      // Transaction rollback via rollbackProcessCwd also clears ttyTables across PID reuse
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        contextKey: 41,
        buffer: tableBuf,
      })
      const txResp = (await host.handleRequest({
        id: nextId++,
        type: "initProcessCwd",
        contextKey: 41,
        cwd: "/",
      })) as { response: { ok: true; result: number } }
      await host.handleRequest({
        id: nextId++,
        type: "rollbackProcessCwd",
        txId: txResp.response.result,
      })
      expect(internals.ttyTables.has(41)).toBe(false)
      await host.handleRequest({ id: nextId++, type: "initProcessCwd", contextKey: 41, cwd: "/" })
      await expect(statPts0(41)).rejects.toThrow(VfsErrnoError)
      await host.handleRequest({ id: nextId++, type: "exitProcess", contextKey: 41 })

      // 6. Late setTtyTable after exitProcess (tombstoned PID) is ignored and never resurrects a binding!
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        contextKey: 41,
        buffer: tableBuf,
      })
      expect(internals.ttyTables.has(41)).toBe(false)
      await expect(statPts0(41)).rejects.toThrow(VfsErrnoError)
    } finally {
      if (authKernel) await authKernel.stopped()
      ctrl.dispose()
      await host.dispose()
    }
  })

  test("ProcessABI poll mixes TTY, pipe, and socket-stream descriptors coherently", () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller()
    const { abi, memory, descriptors } = createDirectAbi(controller, tableBuf, c)
    const view = new DataView(memory.buffer)

    expect(abi.imports.tty_openpt!(0, 1024)).toBe(0)
    const masterFd = view.getUint32(1024, true)
    view.setInt32(1032, 0, true)
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCSPTLCK, 1032)).toBe(0)
    expect(abi.imports.tty_open_peer!(masterFd, 0, 1028)).toBe(0)
    const slaveFd = view.getUint32(1028, true)

    expect(abi.imports.pipe!(1040)).toBe(0)
    const pipeReadFd = view.getUint32(1040, true)
    const pipeWriteFd = view.getUint32(1044, true)

    // Add a socket-kind Stream descriptor with its own shared notification cell
    let socketReady = false
    const socketNotify = new Int32Array(new SharedArrayBuffer(4))
    const socketFd = descriptors.add(
      describeResource({
        kind: "socket",
        notification: socketNotify,
        read: () => 0,
        tryRead: () => (socketReady ? 1 : -EAGAIN),
        write: () => 0,
        tryWrite: () => 0,
        readiness: () => ({
          readable: socketReady,
          writable: true,
          hangup: false,
          nbytes: socketReady ? 1 : 0,
        }),
      }),
      { rightsBase: (1n << 1n) | (1n << 6n) | (1n << 27n), rightsInheriting: 0n },
    )

    const writePollSub = (index: number, fd: number, tag: bigint) => {
      const base = 4096 + index * 16
      view.setUint32(base, 0, true) // kind 0 = readable
      view.setUint32(base + 4, fd, true)
      view.setBigUint64(base + 8, tag, true)
    }
    writePollSub(0, slaveFd, 101n)
    writePollSub(1, pipeReadFd, 202n)
    writePollSub(2, socketFd, 303n)

    // Nothing ready -> count 0
    expect(abi.imports.poll!(4096, 3, 0, 4608)).toBe(0)

    // Socket becomes readable -> only socket fires
    socketReady = true
    Atomics.add(socketNotify, 0, 1)
    expect(abi.imports.poll!(4096, 3, 0, 4608)).toBe(1)
    expect(view.getBigUint64(4608, true)).toBe(303n)

    // Pipe and TTY also become readable -> all 3 fire together!
    const bytes = new Uint8Array(memory.buffer)
    bytes[5000] = 0x70
    expect(abi.imports.write!(pipeWriteFd, 5000, 1)).toBe(1)
    bytes[5001] = 0x04 // ^D EOF on TTY
    expect(abi.imports.write!(masterFd, 5001, 1)).toBe(1)
    expect(abi.imports.poll!(4096, 3, 0, 4608)).toBe(3)

    descriptors.dispose()
    controller.dispose()
  })

  test("openSlaveBySlot enforces POSIX uid/gid/groups/mode permissions and TIOCGPTPEER honors RDONLY/WRONLY rights", () => {
    const { tableBuf, controller } = makeController()
    const owner = makeCaller({
      imageKey: 1,
      pid: 100,
      logicalPid: 100,
      pgid: 100,
      sid: 100,
      uid: 1000,
      gid: 1000,
    })
    // Group access goes by the tty group, which every slave belongs to, never the owner's group.
    const grp = makeCaller({
      imageKey: 2,
      pid: 101,
      logicalPid: 101,
      pgid: 101,
      sid: 101,
      uid: 2000,
      gid: TTY_GROUP_ID,
    })
    const suppGrp = makeCaller({
      imageKey: 3,
      pid: 102,
      logicalPid: 102,
      pgid: 102,
      sid: 102,
      uid: 2001,
      gid: 2001,
      groups: [TTY_GROUP_ID],
    })
    const other = makeCaller({
      imageKey: 4,
      pid: 103,
      logicalPid: 103,
      pgid: 103,
      sid: 103,
      uid: 3000,
      gid: 1000,
    })
    const root = makeCaller({
      imageKey: 5,
      pid: 104,
      logicalPid: 104,
      pgid: 104,
      sid: 104,
      uid: 0,
      gid: 0,
    })

    const m = controller.openPtmx(owner, 0)
    controller.ioctl(owner, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))

    // Owner (0620) can open RDWR; group & supplementary group can open WRONLY only; other denied; root allowed.
    expect(controller.openSlaveBySlot(owner, m.slot, m.generation, TtyOpenFlag.NOCTTY).role).toBe(
      "slave",
    )
    expect(() => controller.openSlaveBySlot(grp, m.slot, m.generation, TtyOpenFlag.NOCTTY)).toThrow(
      ProcessError,
    )
    expect(() =>
      controller.openSlaveBySlot(
        grp,
        m.slot,
        m.generation,
        TtyOpenFlag.NOCTTY | TtyOpenFlag.RDONLY,
      ),
    ).toThrow(ProcessError)
    expect(
      controller.openSlaveBySlot(grp, m.slot, m.generation, TtyOpenFlag.NOCTTY | TtyOpenFlag.WRONLY)
        .role,
    ).toBe("slave")
    expect(
      controller.openSlaveBySlot(
        suppGrp,
        m.slot,
        m.generation,
        TtyOpenFlag.NOCTTY | TtyOpenFlag.WRONLY,
      ).role,
    ).toBe("slave")
    expect(() =>
      controller.openSlaveBySlot(
        other,
        m.slot,
        m.generation,
        TtyOpenFlag.NOCTTY | TtyOpenFlag.WRONLY,
      ),
    ).toThrow(ProcessError)
    expect(controller.openSlaveBySlot(root, m.slot, m.generation, TtyOpenFlag.NOCTTY).role).toBe(
      "slave",
    )

    // ProcessABI TIOCGPTPEER with RDONLY strips WRITE right; WRONLY strips READ right.
    const { abi, memory, descriptors } = createDirectAbi(controller, tableBuf, owner)
    const view = new DataView(memory.buffer)
    expect(abi.imports.tty_openpt!(0, 1024)).toBe(0)
    const mFd = view.getUint32(1024, true)
    view.setInt32(1032, 0, true)
    expect(abi.imports.tty_ioctl!(mFd, TtyIoctl.TIOCSPTLCK, 1032)).toBe(0)

    const roFd = abi.imports.tty_ioctl!(
      mFd,
      TtyIoctl.TIOCGPTPEER,
      TtyOpenFlag.NOCTTY | TtyOpenFlag.RDONLY,
    )
    expect(roFd).toBeGreaterThanOrEqual(0)
    expect(abi.imports.write!(roFd, 2048, 1)).toBe(-ENOTCAPABLE)

    const woFd = abi.imports.tty_ioctl!(
      mFd,
      TtyIoctl.TIOCGPTPEER,
      TtyOpenFlag.NOCTTY | TtyOpenFlag.WRONLY,
    )
    expect(woFd).toBeGreaterThanOrEqual(0)
    expect(abi.imports.read!(woFd, 2048, 1)).toBe(-ENOTCAPABLE)

    descriptors.dispose()
    controller.dispose()
  })

  test("shared devfs mount enforces one mount timestamp across roots, endpoints, and callback tables, and rejects unstamped or foreign tables", async () => {
    // 1. Direct callback-form DevfsDriver: tables attached via attachTtyTable share the mount timestamp
    // across /dev/ptmx, /dev/tty, /dev/pts/N, and TtyEndpoint.stat(); unstamped and foreign tables fail closed.
    const mountBootNs = 1_700_000_000_000_000_000n
    const tableA = allocateTtyTable()
    const tableUnstamped = allocateTtyTable()
    const tableForeign = allocateTtyTable()
    ensureTtyTableBootTime(tableForeign, 1_700_000_060_000_000_000n)

    const viewUnstamped = new TtyTableView(tableUnstamped)
    const viewForeign = new TtyTableView(tableForeign)
    const tablesByPid = new Map<number, TtyTableView>([
      [20, viewUnstamped],
      [30, viewForeign],
    ])
    const devfs = new DevfsDriver({
      bootTimeNs: mountBootNs,
      ttyTable: (caller) => tablesByPid.get(caller.contextKey),
    })
    const viewA = devfs.attachTtyTable(tableA)
    tablesByPid.set(10, viewA)
    expect(viewA.bootTimeNs).toBe(mountBootNs)
    expect(Atomics.load(new Int32Array(tableA), 14)).toBe(2)
    // Re-attaching the same table is a read-only no-op; attaching a foreign-mount table throws without writing.
    expect(devfs.attachTtyTable(tableA).bootTimeNs).toBe(mountBootNs)
    expect(Atomics.load(new Int32Array(tableA), 14)).toBe(2)
    expect(() => devfs.attachTtyTable(tableForeign)).toThrow(RangeError)
    expect(() => new DevfsDriver({ bootTimeNs: mountBootNs, ttyTable: tableForeign })).toThrow(
      RangeError,
    )
    expect(Atomics.load(new Int32Array(tableForeign), 14)).toBe(2)

    const ctrlA = new TtyController(tableA)
    const ctrlUnstamped = new TtyController(tableUnstamped)
    const ctrlForeign = new TtyController(tableForeign)
    try {
      const ttyCaller = makeCaller()
      const masterA = ctrlA.openPtmx(ttyCaller, 0)
      ctrlA.ioctl(ttyCaller, masterA.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      const masterUnstamped = ctrlUnstamped.openPtmx(ttyCaller, 0)
      ctrlUnstamped.ioctl(
        ttyCaller,
        masterUnstamped.endpointId,
        TtyIoctl.TIOCSPTLCK,
        0,
        new Uint8Array(0),
      )
      const masterForeign = ctrlForeign.openPtmx(ttyCaller, 0)
      ctrlForeign.ioctl(
        ttyCaller,
        masterForeign.endpointId,
        TtyIoctl.TIOCSPTLCK,
        0,
        new Uint8Array(0),
      )

      const callerA = { contextKey: 10, uid: 1000, gid: 1000, umask: 0o022 }
      const callerUnstamped = { contextKey: 20, uid: 1000, gid: 1000, umask: 0o022 }
      const callerForeign = { contextKey: 30, uid: 1000, gid: 1000, umask: 0o022 }
      const callerNone = { contextKey: 40, uid: 1000, gid: 1000, umask: 0o022 }
      for (const ino of [5n, 7n]) {
        const a = await devfs.getattr(callerA, ino)
        const n = await devfs.getattr(callerNone, ino)
        expect(a.mtimeNs).toBe(mountBootNs)
        expect(n.mtimeNs).toBe(mountBootNs)
        expect(a.atimeNs).toBe(n.atimeNs)
        expect(a.ctimeNs).toBe(n.ctimeNs)
      }

      const ptsLookup = await devfs.lookup(callerA, 6n, enc.encode("0"))
      expect(ptsLookup).toBeDefined()
      expect(ptsLookup!.inode.mtimeNs).toBe(mountBootNs)
      const ptsAttr = await devfs.getattr(callerA, ptsLookup!.inode.ino)
      expect(ptsAttr.mtimeNs).toBe(mountBootNs)
      const epDirectA = createOwnerTtyTransport(viewA, () => {
        throw new Error("unused")
      }).wrapEndpoint(
        {
          slot: masterA.slot,
          generation: masterA.generation,
          endpointId: masterA.endpointId,
          role: "master",
        },
        0,
      )
      expect(epDirectA.stat().mtime).toBe(mountBootNs)

      // Unstamped and differently stamped callback tables are rejected with EINVAL on both lookup and getattr.
      for (const badCaller of [callerUnstamped, callerForeign]) {
        await expect(devfs.lookup(badCaller, 6n, enc.encode("0"))).rejects.toMatchObject({
          errno: Errno.EINVAL,
        })
        await expect(devfs.getattr(badCaller, ptsLookup!.inode.ino)).rejects.toMatchObject({
          errno: Errno.EINVAL,
        })
      }
    } finally {
      ctrlForeign.dispose()
      ctrlUnstamped.dispose()
      ctrlA.dispose()
    }

    // 2. VfsKernelWorkerHost stamps unstamped roots to the mount timestamp on setTtyTable and rejects foreign timestamps.
    const host = new VfsKernelWorkerHost()
    let nextId = 1
    try {
      await host.handleRequest({
        id: nextId++,
        type: "init",
        config: {
          mounts: [
            { at: "/", type: "tmpfs" },
            { at: "/dev", type: "devfs", createMountPoint: true },
          ],
        },
      })
      const rootA = allocateTtyTable()
      const rootB = allocateTtyTable()
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        contextKey: 101,
        buffer: rootA,
      })
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        contextKey: 202,
        buffer: rootB,
      })
      await host.handleRequest({ id: nextId++, type: "initProcessCwd", contextKey: 101, cwd: "/" })
      await host.handleRequest({ id: nextId++, type: "initProcessCwd", contextKey: 202, cwd: "/" })

      const foreignReject = await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        contextKey: 303,
        buffer: tableForeign,
      })
      expect(foreignReject.response.ok).toBe(false)
      expect(Atomics.load(new Int32Array(tableForeign), 14)).toBe(2)

      const vA = new TtyTableView(rootA)
      const vB = new TtyTableView(rootB)
      expect(vA.bootTimeNs).toBe(vB.bootTimeNs)
      expect(vA.bootTimeNs).toBeGreaterThan(0n)

      const internals = host as unknown as {
        engine: {
          statPath(
            path: Uint8Array,
            opts: { caller: { contextKey: number; uid: number; gid: number; umask: number } },
          ): Promise<{ atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint }>
        }
      }
      const ptmxStatA = await internals.engine.statPath(enc.encode("/dev/ptmx"), {
        caller: { contextKey: 101, uid: 1000, gid: 1000, umask: 0o022 },
      })
      const ptmxStatB = await internals.engine.statPath(enc.encode("/dev/ptmx"), {
        caller: { contextKey: 202, uid: 1000, gid: 1000, umask: 0o022 },
      })
      const ptmxStatNone = await internals.engine.statPath(enc.encode("/dev/ptmx"), {
        caller: { contextKey: 999, uid: 1000, gid: 1000, umask: 0o022 },
      })
      expect(ptmxStatA.mtimeNs).toBe(vA.bootTimeNs)
      expect(ptmxStatB.mtimeNs).toBe(vB.bootTimeNs)
      expect(ptmxStatNone.mtimeNs).toBe(vA.bootTimeNs)

      // Wrapped endpoints (including inherited child wrapping the same root TtyTable) report the exact mount timestamp.
      const epA = createOwnerTtyTransport(vA, () => {
        throw new Error("unused")
      }).wrapEndpoint({ slot: 0, generation: 1, endpointId: 1, role: "slave", viaCtty: true }, 0)
      const epB = createOwnerTtyTransport(vB, () => {
        throw new Error("unused")
      }).wrapEndpoint({ slot: 0, generation: 1, endpointId: 2, role: "master" }, 0)
      expect(epA.stat().mtime).toBe(ptmxStatA.mtimeNs)
      expect(epB.stat().mtime).toBe(ptmxStatB.mtimeNs)

      // 3. Deterministic interleaving: TtyController / TtyTableWriter never overwrites or races the devfs-owned bootTimeNs.
      const zeroRoot = allocateTtyTable()
      const viewZero = new TtyTableView(zeroRoot)
      expect(viewZero.bootTimeNs).toBe(0n)
      // Owner initializes TtyController BEFORE devfs stamps the mount timestamp.
      const ctrlBefore = new TtyController(zeroRoot)
      expect(viewZero.bootTimeNs).toBe(0n)
      const stampedNs = 0x18e2_3456_789a_bc00n
      ensureTtyTableBootTime(zeroRoot, stampedNs)
      expect(viewZero.bootTimeNs).toBe(stampedNs)
      // Owner publishes slot 0 updates AND creates another TtyController AFTER devfs stamped it -> timestamp stays intact!
      const owner = makeCaller()
      const master = ctrlBefore.openPtmx(owner, 0)
      expect(master.slot).toBe(0)
      expect(viewZero.bootTimeNs).toBe(stampedNs)
      const ctrlAfter = new TtyController(zeroRoot)
      expect(viewZero.bootTimeNs).toBe(stampedNs)
      ctrlAfter.dispose()
      ctrlBefore.dispose()
    } finally {
      await host.dispose()
    }
  })

  test("root registration stamps TTY boot time synchronously before owner or guest sees the table, even while VFS setTtyTable is held", async () => {
    const KernelWorker = kernelWorkerClass()
    let fakeFsWorker: InstanceType<typeof KernelWorker> | undefined
    let releaseSetTtyTable!: () => void
    const setTtyTableGate = new Promise<void>((resolve) => {
      releaseSetTtyTable = resolve
    })
    const heldSetTtyPids: number[] = []
    let markSetTtySeen!: () => void
    const firstSetTtySeen = new Promise<void>((resolve) => {
      markSetTtySeen = resolve
    })
    let markRootSetTtyDone!: () => void
    const rootSetTtyDone = new Promise<void>((resolve) => {
      markRootSetTtyDone = resolve
    })

    const ownerHelper = inProcessOwner()
    let ownerSeenBootNs: bigint | undefined
    let ownerSeenSeq: number | undefined
    let rootPidForDone: number | undefined

    const recordRootPost = (msg: unknown): void => {
      if (!msg || typeof msg !== "object") return
      if ((msg as { type?: string }).type !== "root") return
      const buf = (msg as { ttyTable?: SharedArrayBuffer }).ttyTable
      if (!buf) return
      ownerSeenBootNs = new TtyTableView(buf).bootTimeNs
      ownerSeenSeq = Atomics.load(new Int32Array(buf), 14)
    }

    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: () => {
          fakeFsWorker = new KernelWorker()
          const kernel = fakeFsWorker.kernel
          const origHandle = kernel.handleRequest.bind(kernel)
          kernel.handleRequest = async (req, deliver) => {
            if (req.type !== "setTtyTable") return origHandle(req, deliver)
            heldSetTtyPids.push(req.contextKey)
            if (heldSetTtyPids.length === 1) markSetTtySeen()
            await setTtyTableGate
            const res = await origHandle(req, deliver)
            if (req.contextKey === rootPidForDone) markRootSetTtyDone()
            return res
          }
          return fakeFsWorker as unknown as Worker
        },
        processOwner: () => {
          const worker = ownerHelper.source()
          const origPost = worker.postMessage.bind(worker)
          worker.postMessage = ((msg: unknown, transfer?: StructuredSerializeOptions) => {
            recordRootPost(msg)
            origPost(msg, transfer as Transferable[])
          }) as Worker["postMessage"]
          return worker
        },
      },
    })

    const controllerToDispose: TtyController[] = []
    try {
      await runtime.filesystem.ready()
      const service = await runtime.processes()
      const rootIdentity = runtime.filesystem.createIdentity()
      rootPidForDone = rootIdentity.contextKey
      const transport = createWorkerProcessTransport({
        pid: runtime.identities.pid(),
        job: runtime.identities.job(),
        identity: runtime.identities.buffer,
        cwd: "/",
      })
      transport.data = { filesystem: rootIdentity }
      await service.adoptRuntimeRoot(transport, { memory: [] })
      await firstSetTtySeen
      // Starting the owner channel flushes `{ type: "root", ttyTable }` to the process-owner worker
      // while the VFS worker's `setTtyTable` request is still blocked on `setTtyTableGate`.
      service.processOwner(transport.pid)

      const tableBuf = (
        transport.data as { readonly ttyTable: { readonly buffer: SharedArrayBuffer } }
      ).ttyTable.buffer
      const tableWords = new Int32Array(tableBuf)
      const tableView = new TtyTableView(tableBuf)

      // Process owner already observed the final devfs mount timestamp on `{ type: "root" }`
      // while the VFS worker's `setTtyTable` request is still blocked on `setTtyTableGate`.
      expect(ownerSeenBootNs).toBeDefined()
      expect(ownerSeenBootNs!).toBeGreaterThan(0n)
      expect(ownerSeenSeq).toBe(2)
      expect(tableView.bootTimeNs).toBe(ownerSeenBootNs!)
      expect(heldSetTtyPids).toContain(rootIdentity.contextKey)

      const internals = fakeFsWorker!.kernel as unknown as {
        engine: {
          statPath(
            path: Uint8Array,
            opts: { caller: { contextKey: number; uid: number; gid: number; umask: number } },
          ): Promise<{ atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; rdev?: bigint }>
        }
      }
      const caller = { contextKey: rootIdentity.contextKey, uid: 1000, gid: 1000, umask: 0o022 }
      const ptmxStat = await internals.engine.statPath(enc.encode("/dev/ptmx"), { caller })
      const ttyStat = await internals.engine.statPath(enc.encode("/dev/tty"), { caller })
      expect(ptmxStat.mtimeNs).toBe(tableView.bootTimeNs)
      expect(ttyStat.mtimeNs).toBe(tableView.bootTimeNs)

      // Drive PTY opens and endpoint stats BEFORE the VFS worker processes `setTtyTable`:
      // master, peer-opened slave, and inherited /dev/tty endpoints all report the mount timestamp.
      const ctrl = new TtyController(tableBuf)
      controllerToDispose.push(ctrl)
      const ttyCaller = makeCaller({ pid: rootIdentity.contextKey, sid: rootIdentity.contextKey })
      const master = ctrl.openPtmx(ttyCaller, 0)
      ctrl.ioctl(ttyCaller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      const slave = ctrl.openPeerByMaster(ttyCaller, master.endpointId, 0)
      const endpointTransport = createOwnerTtyTransport(tableView, () => {
        throw new Error("unused")
      })
      const masterEp = endpointTransport.wrapEndpoint(
        {
          slot: master.slot,
          generation: master.generation,
          endpointId: master.endpointId,
          role: "master",
        },
        0,
      )
      const slaveEp = endpointTransport.wrapEndpoint(
        {
          slot: slave.slot,
          generation: slave.generation,
          endpointId: slave.endpointId,
          role: "slave",
        },
        0,
      )
      const inheritedCttyEp = endpointTransport.wrapEndpoint(
        {
          slot: slave.slot,
          generation: slave.generation,
          endpointId: slave.endpointId,
          role: "slave",
          viaCtty: true,
        },
        0,
      )

      for (const ep of [masterEp, slaveEp, inheritedCttyEp]) {
        const st = ep.stat()
        expect(st.atime).toBe(ptmxStat.mtimeNs)
        expect(st.mtime).toBe(ptmxStat.mtimeNs)
        expect(st.ctime).toBe(ptmxStat.mtimeNs)
      }

      // Release VFS `setTtyTable` and wait for it to finish; VFS skips rewriting because the timestamp matches.
      releaseSetTtyTable()
      await rootSetTtyDone
      expect(Atomics.load(tableWords, 14)).toBe(2)
      expect(tableView.bootTimeNs).toBe(ptmxStat.mtimeNs)

      const ptsStat = await internals.engine.statPath(enc.encode(`/dev/pts/${master.slot}`), {
        caller,
      })
      expect(ptsStat.mtimeNs).toBe(ptmxStat.mtimeNs)
      expect(masterEp.stat().mtime).toBe(ptsStat.mtimeNs)
      expect(slaveEp.stat().mtime).toBe(ptsStat.mtimeNs)
      expect(inheritedCttyEp.stat().mtime).toBe(ptsStat.mtimeNs)
      // Each endpoint reports the device number its devfs node reports, Linux's numbering:
      // ptmx 5:2, /dev/tty 5:0 and /dev/pts/N 136:N, in the dev_t layout libc decodes.
      expect(ptmxStat.rdev).toBe((5n << 8n) | 2n)
      expect(ttyStat.rdev).toBe(5n << 8n)
      expect(ptsStat.rdev).toBe((136n << 8n) | BigInt(master.slot))
      expect(masterEp.stat().rdev).toBe(ptmxStat.rdev)
      expect(slaveEp.stat().rdev).toBe(ptsStat.rdev)
      expect(inheritedCttyEp.stat().rdev).toBe(ttyStat.rdev)

      // Direct SharedFilesystem.setTtyTable stamps synchronously once per buffer even across child PIDs.
      const directFs = new SharedFilesystem({
        storage: "memory",
        worker: () => new KernelWorker() as unknown as Worker,
      })
      try {
        await directFs.ready()
        const sharedBuf = allocateTtyTable()
        const sharedWords = new Int32Array(sharedBuf)
        directFs.setTtyTable(10, sharedBuf)
        const stamped = new TtyTableView(sharedBuf).bootTimeNs
        expect(stamped).toBeGreaterThan(0n)
        expect(Atomics.load(sharedWords, 14)).toBe(2)
        directFs.setTtyTable(11, sharedBuf)
        expect(Atomics.load(sharedWords, 14)).toBe(2)
        expect(new TtyTableView(sharedBuf).bootTimeNs).toBe(stamped)
        const foreignBuf = allocateTtyTable()
        ensureTtyTableBootTime(foreignBuf, stamped + 60_000_000_000n)
        expect(() => directFs.setTtyTable(12, foreignBuf)).toThrow(RangeError)
        expect(Atomics.load(new Int32Array(foreignBuf), 14)).toBe(2)
      } finally {
        await directFs.dispose()
      }
    } finally {
      releaseSetTtyTable()
      for (const ctrl of controllerToDispose) ctrl.dispose()
      await runtime.dispose()
    }
  })
})
