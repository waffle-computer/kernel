import { afterEach, describe, expect, test } from "bun:test"
import { EAGAIN, EBADF, EINVAL, ENOTCAPABLE, EPERM } from "../core/control/errno.js"
import { DescriptorTable, type Readiness, type Stream } from "../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { NodeKinds } from "../core/node-kinds.js"
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js"
import { CLOCK_REALTIME } from "../core/wasi/constants.js"
import {
  EVENT_FD_WASI_RIGHTS,
  EventFdProcLabel,
  EventfdFlag,
  SignalfdFlag,
  SignalfdSiginfoLayout,
  TimerfdClockId,
  TimerfdCreateFlag,
  TimerfdSettimeFlag,
} from "../core/wasi/event-fd-constants.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import {
  runUnifiedWaitLoop,
  WaitLoopStatus,
  WaitProbeKind,
  WaitWordKind,
} from "../core/wasi/wait-loop.js"
import { ProcessABI } from "../proc/abi.js"
import { PollKind } from "../proc/abi/poll.js"
import { type ControlCells, controlLoad, controlStore } from "../proc/control.js"
import { directoryState, reserveDirectorySpawn } from "../proc/directory.js"
import { claimOutcome } from "../proc/outcome.js"
import { PipeController } from "../proc/pipes.js"
import { createOwnerTimerStore, type OwnerTimerStore } from "../proc/owner/timers.js"
import { SiCode, TimerClock, TimerNotify } from "../proc/owner/timer-codec.js"
import { serveChildConfirmed } from "../proc/owner/sigchld.js"
import { serveGuestSignalDisposition, serveGuestSignalMask } from "../proc/owner/stop.js"
import { serveClaimSignalfd, SignalfdMaskStore } from "../proc/owner/signals.js"
import {
  publishSignal,
  SignalClaim,
  SignalDisposition,
  SignalMaskHow,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  waitablePendingSignalBits,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerDescriptorCodec,
} from "../proc/worker-client.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { FsContextTable } from "../vfs/kernel/index.js"
import {
  CanonicalOfd,
  endpointInstallOptions,
  OfdResourceKind,
  STATUS_FLAG_NONBLOCK,
} from "../vfs/kernel/ofd.js"
import {
  createEventfdState,
  eventfdPollMask,
  eventfdTryRead,
  eventfdTryWrite,
} from "../vfs/kernel/eventfd.js"
import {
  createSignalfdState,
  releaseSignalfdState,
  updateSignalfdMask,
  type SignalfdOwnerBridge,
} from "../vfs/kernel/signalfd.js"
import {
  createTimerfdState,
  timerfdGettime,
  timerfdPollMask,
  timerfdSettime,
  timerfdTryRead,
  type TimerfdClockHooks,
} from "../vfs/kernel/timerfd.js"
import { ExecReservation } from "../vfs/kernel/exec-successor.js"
import { descriptorLinkText } from "../vfs/kernel/proc-link-text.js"
import {
  allocateVfsIdentity,
  createIdentityAllocator,
  type VfsConnection,
} from "../vfs/runtime-bridge.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import {
  CallHold,
  EVENT_NOTIFY_BYTES,
  MAX_ADMITTED_LANES,
  EVENT_NOTIFY_SLOT_UNASSIGNED,
  FcntlFdCmd,
  VfsOpcode,
  WORD_CALL_HOLD,
  WORD_WATCH_KICK_ARMED,
} from "../vfs/transport/lane-layout.js"
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js"
import { LaneSupervisor } from "../vfs/transport/supervisor.js"
import type { CallerContext } from "../vfs/types.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { SocketTransfers } from "../vfs/worker/socket-transfers.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"
import { createOwnerCommits } from "./owner-harness.js"
import { TestVfs } from "./vfs-test-fs.js"

const USER: Omit<CallerContext, "contextKey"> = { uid: 1000, gid: 1000, groups: [], umask: 0o022 }
const NS_PER_MS = 1_000_000n
const NS_PER_SEC = 1_000_000_000n
const UINT64_MAX = 0xffff_ffff_ffff_ffffn

interface ScheduledTimer {
  readonly id: number
  readonly fireAtMs: number
  readonly cb: () => void
  cleared: boolean
}

class FakeTimerfdClock {
  realtimeNs = 1_700_000_000n * NS_PER_SEC
  monotonicNs = 0n
  monoOriginNs = 1_700_000_000n * NS_PER_SEC
  private nextId = 1
  readonly timers: ScheduledTimer[] = []

  get activeCount(): number {
    let count = 0
    for (const t of this.timers) {
      if (!t.cleared) count++
    }
    return count
  }

  readonly hooks: TimerfdClockHooks = {
    nowNs: (clockId) => (clockId === CLOCK_REALTIME ? this.realtimeNs : this.monotonicNs),
    monotonicOriginNs: () => this.monoOriginNs,
    setTimer: (cb, ms) => {
      const id = this.nextId++
      const nowMs = Number(this.monotonicNs / NS_PER_MS)
      this.timers.push({ id, fireAtMs: nowMs + ms, cb, cleared: false })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: (handle) => {
      const id = handle as unknown as number
      for (const t of this.timers) {
        if (t.id === id) t.cleared = true
      }
    },
  }

  setNowMs(ms: number): void {
    const deltaNs = BigInt(ms) * NS_PER_MS - this.monotonicNs
    this.monotonicNs += deltaNs
    this.realtimeNs += deltaNs
  }

  fireDue(): void {
    const nowMs = Number(this.monotonicNs / NS_PER_MS)
    for (const t of Array.from(this.timers)) {
      if (!t.cleared && t.fireAtMs <= nowMs) {
        t.cleared = true
        t.cb()
      }
    }
  }
}

async function createKernelRig(
  options: {
    readonly timerfdClock?: TimerfdClockHooks
    readonly signalfdBridge?: SignalfdOwnerBridge
  } = {},
) {
  const budget = new TmpfsBudget(32 * 1024 * 1024)
  const engine = new VfsEngine({ tmpfsBudget: budget })
  const driver = new TmpfsDriver({
    volumeId: "s2-test",
    budget,
    rootMode: 0o755,
    uid: 1000,
    gid: 1000,
  })
  await engine.mount({ at: "/", driver, type: "tmpfs" })
  const supervisor = new LaneSupervisor()
  const processTable = new FsContextTable(engine)
  const eventNotify = new SharedArrayBuffer(EVENT_NOTIFY_BYTES)
  const eventNotifyWords = new Int32Array(eventNotify)
  const watchWakes: number[] = []
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable,
    eventNotify,
    timerfdClock: options.timerfdClock,
    signalfdBridge: options.signalfdBridge,
    onWatchWake: (laneId) => watchWakes.push(laneId),
  })
  const allocator = createIdentityAllocator()
  const rootRevocation = new SharedArrayBuffer(4)
  const ports: MessagePort[] = []

  const attachLane = (
    existingContextKey?: CallerContext["contextKey"],
    existingSlotTable?: SharedArrayBuffer,
  ) => {
    const identity = allocateVfsIdentity({
      allocator,
      ownerEpoch: 1,
      rootRevocation,
      caller: USER,
      ...(existingContextKey ? { contextKey: existingContextKey } : {}),
    })
    const slotTable = existingSlotTable ?? identity.slotTable
    const admitted = supervisor.registerExternalLane(identity.laneId, identity.sab)
    const channel = new MessageChannel()
    ports.push(channel.port1, channel.port2)
    const parkSab = new SharedArrayBuffer(4)
    dispatcher.attachLane(admitted.view, channel.port1, {
      caller: identity.caller,
      slotTable,
      park: parkSab,
    })
    const eventNotifySlot = dispatcher.eventNotifySlotOf(identity.laneId)
    if (eventNotifySlot === undefined) {
      throw new Error(`Expected eventNotifySlot for lane ${identity.laneId}`)
    }
    const connection: VfsConnection = {
      ...identity,
      port: channel.port2,
      eventNotify,
      eventNotifySlot,
    }
    return {
      identity,
      connection,
      park: new Int32Array(parkSab),
      eventNotifySlot,
    }
  }

  return {
    engine,
    supervisor,
    processTable,
    dispatcher,
    eventNotify,
    eventNotifyWords,
    watchWakes,
    attachLane,
    async dispose() {
      await dispatcher.close()
      for (const port of ports) {
        try {
          port.close()
        } catch {}
      }
    },
  }
}

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe("Slice S2: EventNotify bounded slots & forced lane detach", () => {
  test("sequential lane admission past the slot count recycles bounded slots and drains tokens on forced detach", async () => {
    const rig = await createKernelRig()
    cleanups.push(() => rig.dispose())

    // Attach and detach more sequential lanes than there are slots, verifying slot recycling.
    const seenSlots = new Set<number>()
    for (let i = 0; i <= MAX_ADMITTED_LANES; i++) {
      const lane = rig.attachLane()
      expect(lane.identity.laneId).toBe(i + 1)
      expect(lane.eventNotifySlot).toBeGreaterThanOrEqual(0)
      expect(lane.eventNotifySlot).toBeLessThan(MAX_ADMITTED_LANES)
      seenSlots.add(lane.eventNotifySlot)
      rig.dispatcher.detachLane(lane.identity.laneId)
      rig.supervisor.releaseLane(lane.identity.laneId)
    }
    expect(seenSlots.size).toBeGreaterThan(0)

    // Enroll a real EventWaitToken on lane A via EVENTFD_READ (returning EAGAIN + enrolling wait),
    // and enroll a second token on surviving lane B. Then force detachLane on A WITHOUT calling
    // EVENT_FD_UNWATCH: A's token must drain automatically and its slot must recycle cleanly!
    const laneA = rig.attachLane()
    const laneB = rig.attachLane(laneA.identity.contextKey, laneA.identity.slotTable)
    const clientA = new VfsGuestClient({
      laneId: laneA.identity.laneId,
      sab: laneA.identity.sab,
      doorbellPort: laneA.connection.port,
      ownerEpoch: laneA.identity.ownerEpoch,
      caller: laneA.identity.caller,
      eventNotify: rig.eventNotify,
      eventNotifySlot: laneA.eventNotifySlot,
    })
    const clientB = new VfsGuestClient({
      laneId: laneB.identity.laneId,
      sab: laneB.identity.sab,
      doorbellPort: laneB.connection.port,
      ownerEpoch: laneB.identity.ownerEpoch,
      caller: laneB.identity.caller,
      eventNotify: rig.eventNotify,
      eventNotifySlot: laneB.eventNotifySlot,
    })
    cleanups.push(() => {
      clientA.close()
      clientB.close()
    })

    const created = await clientA.invokeAsync(VfsOpcode.EVENTFD_CREATE, 0, 0n, 0n, 0n)
    expect(created.errno).toBe(0)
    const fdA = Number(created.res)
    const dupReply = await clientA.invokeAsync(VfsOpcode.DUP, 0, BigInt(fdA), 0n, 0n)
    expect(dupReply.errno).toBe(0)
    const fdB = Number(dupReply.res)
    const proc = rig.processTable.requireProcess(laneA.identity.contextKey)
    const ofd = proc.fds.require(fdA).ofd
    expect(ofd.resource.kind).toBe(OfdResourceKind.EVENTFD)
    const efdState = (
      ofd.resource as Extract<typeof ofd.resource, { kind: typeof OfdResourceKind.EVENTFD }>
    ).state

    // Both lane A and lane B enroll real wait tokens by attempting reads on empty eventfd.
    const readA = await clientA.invokeAsync(VfsOpcode.EVENTFD_READ, 0, BigInt(fdA), 0n, 101n)
    expect(readA.errno).toBe(Errno.EAGAIN)
    const readB = await clientB.invokeAsync(VfsOpcode.EVENTFD_READ, 0, BigInt(fdB), 0n, 202n)
    expect(readB.errno).toBe(Errno.EAGAIN)
    expect(efdState.waiterTokens.size).toBe(2)

    // Forced detach of lane A (guest `finally` never runs) drains lane A's token & recycles its slot!
    const slotA = laneA.eventNotifySlot
    rig.dispatcher.detachLane(laneA.identity.laneId)
    rig.supervisor.releaseLane(laneA.identity.laneId)
    expect(efdState.waiterTokens.size).toBe(1)

    // Re-attach lane C (reusing slotA); delayed write must bump lane B's slot ONLY, not lane C's!
    const laneC = rig.attachLane()
    expect(laneC.eventNotifySlot).toBe(slotA)
    const beforeC = Atomics.load(rig.eventNotifyWords, laneC.eventNotifySlot)
    const beforeB = Atomics.load(rig.eventNotifyWords, laneB.eventNotifySlot)
    const writeRes = await clientB.invokeAsync(VfsOpcode.EVENTFD_WRITE, 0, BigInt(fdB), 5n, 0n)
    expect(writeRes.errno).toBe(0)
    expect(Atomics.load(rig.eventNotifyWords, laneB.eventNotifySlot)).toBe(beforeB + 1)
    expect(Atomics.load(rig.eventNotifyWords, laneC.eventNotifySlot)).toBe(beforeC)
    const drained = await clientB.invokeAsync(VfsOpcode.EVENTFD_READ, 0, BigInt(fdB), 0n, 0n)
    expect(drained.errno).toBe(0)
    expect(drained.res).toBe(5n)
    expect(EVENT_NOTIFY_SLOT_UNASSIGNED).toBe(-1)
  })
})

describe("Slice S2: eventfd state machine", () => {
  test("counter mode, EFD_SEMAPHORE, UINT64_MAX boundary, and poll bits", () => {
    const counter = createEventfdState(3, 0)
    expect(eventfdPollMask(counter)).toBe(PollEvent.POLLIN | PollEvent.POLLOUT)
    expect(eventfdTryRead(counter)).toBe(3n)
    expect(eventfdPollMask(counter)).toBe(PollEvent.POLLOUT)
    expect(eventfdTryRead(counter)).toBeNull()

    // UINT64_MAX write rejected with EINVAL.
    expect(() => eventfdTryWrite(counter, UINT64_MAX)).toThrow(VfsErrnoError)
    expect(eventfdTryWrite(counter, UINT64_MAX - 1n)).toBe(true)
    expect(eventfdPollMask(counter)).toBe(PollEvent.POLLIN)
    // Counter full -> EAGAIN (returns false).
    expect(eventfdTryWrite(counter, 1n)).toBe(false)
    expect(eventfdTryRead(counter)).toBe(UINT64_MAX - 1n)
    expect(eventfdPollMask(counter)).toBe(PollEvent.POLLOUT)

    // POLLERR when count === UINT64_MAX.
    counter.count = UINT64_MAX
    expect(eventfdPollMask(counter) & PollEvent.POLLERR).toBe(PollEvent.POLLERR)

    // EFD_SEMAPHORE decrements by 1 each read.
    const sem = createEventfdState(2, EventfdFlag.SEMAPHORE)
    expect(eventfdTryRead(sem)).toBe(1n)
    expect(eventfdTryRead(sem)).toBe(1n)
    expect(eventfdTryRead(sem)).toBeNull()
  })
})

describe("Slice S2: timerfd two-phase injected-clock state machine", () => {
  test("t=10 interval=10: two polls + read at t=11 returns 1, read at t=21 returns 1, stale callbacks ignored", () => {
    const clock = new FakeTimerfdClock()
    const timer = createTimerfdState(TimerfdClockId.MONOTONIC, 0, clock.hooks)
    let wakes = 0
    timer.waiterTokens.add({
      tokenId: 1,
      laneId: 1,
      wake: () => wakes++,
    })

    // Arm at t=0: initial=10ms, interval=10ms.
    const prev = timerfdSettime(
      timer,
      0,
      { intervalSec: 0n, intervalNsec: 10_000_000, valueSec: 0n, valueNsec: 10_000_000 },
      clock.monoOriginNs,
    )
    expect(prev).toEqual({ intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 })
    const initialCb = clock.timers[0]!.cb

    // Advance to t=11ms WITHOUT firing host timer yet: poll() discovers expiry via Phase 1 once.
    clock.setNowMs(11)
    expect(timerfdPollMask(timer)).toBe(PollEvent.POLLIN)
    expect(timer.ticks).toBe(1n)
    expect(wakes).toBe(1)

    // Second poll() at t=11ms must be a strict no-op (no double tick, no periodic advance, no extra wake).
    expect(timerfdPollMask(timer)).toBe(PollEvent.POLLIN)
    expect(timer.ticks).toBe(1n)
    expect(wakes).toBe(1)

    // read() at t=11ms returns 1n and arms next deadline t=20ms.
    expect(timerfdTryRead(timer)).toBe(1n)
    expect(timer.armed).toBe(true)
    expect(timer.deadlineNs).toBe(20n * NS_PER_MS)

    // Firing the stale initial callback after read() must be a strict no-op.
    initialCb()
    expect(timer.ticks).toBe(0n)
    expect(wakes).toBe(1)

    // Advance to t=21ms and read(): must return 1n (NOT 2n!).
    clock.setNowMs(21)
    expect(timerfdTryRead(timer)).toBe(1n)
    expect(timer.deadlineNs).toBe(30n * NS_PER_MS)
  })

  test("gettime() discovering overdue expiry wakes blocked sibling; settime old_value advances & resets ticks", () => {
    const clock = new FakeTimerfdClock()
    const timer = createTimerfdState(TimerfdClockId.BOOTTIME, 0, clock.hooks)
    let wakes = 0
    timer.waiterTokens.add({
      tokenId: 1,
      laneId: 1,
      wake: () => wakes++,
    })

    // Periodic timer: 10ms initial, 10ms interval.
    timerfdSettime(
      timer,
      0,
      { intervalSec: 0n, intervalNsec: 10_000_000, valueSec: 0n, valueNsec: 10_000_000 },
      clock.monoOriginNs,
    )

    // Advance to t=35ms (3 expirations elapsed: 10, 20, 30; next deadline 40, remaining 5ms).
    clock.setNowMs(35)
    const snap = timerfdGettime(timer)
    expect(wakes).toBe(1)
    expect(timer.ticks).toBe(3n)
    expect(snap.intervalNsec).toBe(10_000_000)
    expect(snap.valueNsec).toBe(5_000_000)

    // Now advance to t=47ms (4th expiration at 40, remaining 3ms) and call settime to disarm.
    clock.setNowMs(47)
    const oldVal = timerfdSettime(
      timer,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 },
      clock.monoOriginNs,
    )
    expect(oldVal.intervalNsec).toBe(10_000_000)
    expect(oldVal.valueNsec).toBe(3_000_000)
    // Ticks must be reset on settime and timer disarmed.
    expect(timer.ticks).toBe(0n)
    expect(timer.armed).toBe(false)
    expect(clock.activeCount).toBe(0)
  })

  test("clock validation, alarm EPERM, TFD_TIMER_CANCEL_ON_SET, and one-shot disarm on read", () => {
    const clock = new FakeTimerfdClock()
    expect(() => createTimerfdState(TimerfdClockId.REALTIME_ALARM, 0, clock.hooks)).toThrow(
      VfsErrnoError,
    )
    try {
      createTimerfdState(TimerfdClockId.BOOTTIME_ALARM, 0, clock.hooks)
      expect.unreachable()
    } catch (err) {
      expect((err as VfsErrnoError).errno).toBe(Errno.EPERM)
    }

    // REALTIME | ABSTIME accepts TFD_TIMER_CANCEL_ON_SET.
    const rt = createTimerfdState(TimerfdClockId.REALTIME, 0, clock.hooks)
    const futureSec = clock.realtimeNs / NS_PER_SEC + 5n
    timerfdSettime(
      rt,
      TimerfdSettimeFlag.ABSTIME | TimerfdSettimeFlag.CANCEL_ON_SET,
      { intervalSec: 0n, intervalNsec: 0, valueSec: futureSec, valueNsec: 0 },
      clock.monoOriginNs,
    )
    expect(rt.armed).toBe(true)

    // Advance 6s, read one-shot -> returns 1n and disarms.
    clock.setNowMs(6_000)
    expect(timerfdTryRead(rt)).toBe(1n)
    expect(rt.armed).toBe(false)
    expect(timerfdTryRead(rt)).toBeNull()
  })
})

describe("Slice S2: signalfd commit order, ProcessOwner claim, and signal dispositions", () => {
  test("mask replacement commits in ProcessOwner BEFORE waffle-fs exposes it and wakes waiters", async () => {
    const order: string[] = []
    const gate = Promise.withResolvers<void>()
    const deleted: bigint[] = []
    const bridge: SignalfdOwnerBridge = {
      setMask: async (_ofdId, mask) => {
        order.push(`owner:begin:${mask}`)
        await gate.promise
        order.push(`owner:acked:${mask}`)
      },
      deleteMask: (ofdId) => deleted.push(ofdId),
    }

    const sfd = createSignalfdState(1n << BigInt(Signal.SIGUSR1 - 1))
    let wakes = 0
    sfd.waiterTokens.add({
      tokenId: 1,
      laneId: 1,
      wake: () => {
        order.push(`wake:${sfd.mask}`)
        wakes++
      },
    })

    const nextRawMask =
      (1n << BigInt(Signal.SIGUSR2 - 1)) |
      (1n << BigInt(Signal.SIGKILL - 1)) |
      (1n << BigInt(Signal.SIGSTOP - 1))
    const updating = updateSignalfdMask(42n, sfd, nextRawMask, bridge)
    // While ProcessOwner ack is in flight, sfd.maskUpdating is set and sfd.mask is still the old mask!
    expect(sfd.maskUpdating).toBeDefined()
    expect(sfd.mask).toBe(1n << BigInt(Signal.SIGUSR1 - 1))

    gate.resolve()
    const committed = await updating
    expect(committed).toBe(1n << BigInt(Signal.SIGUSR2 - 1))
    expect(sfd.mask).toBe(1n << BigInt(Signal.SIGUSR2 - 1))
    expect(sfd.maskUpdating).toBeUndefined()
    expect(wakes).toBe(1)
    expect(order).toEqual([
      `owner:begin:${1n << BigInt(Signal.SIGUSR2 - 1)}`,
      `owner:acked:${1n << BigInt(Signal.SIGUSR2 - 1)}`,
      `wake:${1n << BigInt(Signal.SIGUSR2 - 1)}`,
    ])

    releaseSignalfdState(42n, sfd, bridge)
    releaseSignalfdState(42n, sfd, bridge)
    expect(deleted).toEqual([42n])
  })

  test("ProcessOwner claimSignalfd dequeues ordinary, SIGCHLD, POSIX timer signals, respects SIG_DFL/SIG_IGN, and rejects secondary pthreads", () => {
    const env = makeS2a2OwnerEnv()
    const clock = new FakeTimerfdClock()
    const timers: OwnerTimerStore = createOwnerTimerStore(
      () => env.image.root,
      {},
      clock.hooks as unknown as Parameters<typeof createOwnerTimerStore>[2],
    )
    ;(env.image.root as { timers?: OwnerTimerStore }).timers = timers
    cleanups.push(() => timers.dispose())
    const store = new SignalfdMaskStore()
    const ofdId = 77n
    const usr1Bit = 1n << BigInt(Signal.SIGUSR1 - 1)
    const usr2Bit = 1n << BigInt(Signal.SIGUSR2 - 1)
    const alrmBit = 1n << BigInt(Signal.SIGALRM - 1)
    const chldBit = 1n << BigInt(Signal.SIGCHLD - 1)
    store.set(ofdId, usr1Bit | usr2Bit | alrmBit | chldBit)

    const parentRow = directoryState(env.image.handle)
    const pid = parentRow.processIdentity.pid

    // 1. Unblocked SIG_IGN on SIGUSR2 -> discarded on delivery, NOT readable via signalfd.
    serveGuestSignalDisposition(env.image, Signal.SIGUSR2, SignalDisposition.IGNORE)
    publishSignal(parentRow.signals.signalState, Signal.SIGUSR2)
    expect(serveClaimSignalfd(env.image, store, ofdId, 4).result).toBe(0)

    // 2. Blocked SIG_DFL (SIGUSR1) + blocked SIG_IGN (SIGUSR2) -> BOTH readable via signalfd!
    serveGuestSignalMask(env.image, SignalMaskHow.BLOCK, usr1Bit | usr2Bit | alrmBit | chldBit)
    publishSignal(parentRow.signals.signalState, Signal.SIGUSR1)
    publishSignal(parentRow.signals.signalState, Signal.SIGUSR2)

    // 3. Ignored POSIX timer (SIGUSR2 has SIG_IGN even though blocked) -> discarded at generation!
    const ignoredTimerId = timers.timerCreate(
      pid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGUSR2,
      111,
      0,
    )
    timers.timerSettime(
      pid,
      ignoredTimerId,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 5_000_000 },
      clock.monoOriginNs,
    )

    // 4. Caught/default blocked POSIX timer (SIGALRM has SIG_DFL + blocked) -> readable with SI_TIMER!
    const liveTimerId = timers.timerCreate(
      pid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGALRM,
      0x1234,
      0x5678,
    )
    timers.timerSettime(
      pid,
      liveTimerId,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 5_000_000 },
      clock.monoOriginNs,
    )
    clock.setNowMs(10)
    clock.fireDue()

    // 5. Secondary pthread view on same process must claim 0 records.
    const secondaryImage = {
      ...env.image,
      key: env.image.key + 999,
    }
    expect(serveClaimSignalfd(secondaryImage, store, ofdId, 8).result).toBe(0)

    // 6. Main thread drains multi-128B batch in one call!
    const claimed = serveClaimSignalfd(env.image, store, ofdId, 8)
    expect(claimed.result).toBe(3)
    expect(claimed.replyPayload.byteLength).toBe(3 * SignalfdSiginfoLayout.BYTES)
    const dv = new DataView(claimed.replyPayload.buffer, claimed.replyPayload.byteOffset)
    const seenSignos: number[] = []
    let sawTimerRecord = false
    for (let i = 0; i < claimed.result; i++) {
      const base = i * SignalfdSiginfoLayout.BYTES
      const signo = dv.getUint32(base + SignalfdSiginfoLayout.SIGNO, true)
      const code = dv.getInt32(base + SignalfdSiginfoLayout.CODE, true)
      seenSignos.push(signo)
      if (signo === Signal.SIGALRM && code === SiCode.SI_TIMER) {
        sawTimerRecord = true
        expect(dv.getUint32(base + SignalfdSiginfoLayout.TID, true)).toBe(liveTimerId)
        expect(dv.getInt32(base + SignalfdSiginfoLayout.INT, true)).toBe(0x1234)
        expect(dv.getBigUint64(base + SignalfdSiginfoLayout.PTR, true)).toBe(
          (0x5678n << 32n) | 0x1234n,
        )
      }
    }
    expect(seenSignos.toSorted((a, b) => a - b)).toEqual([
      Signal.SIGUSR1,
      Signal.SIGUSR2,
      Signal.SIGALRM,
    ])
    expect(sawTimerRecord).toBe(true)

    // 7. SIGCHLD via serveChildConfirmed carries child pid/status/code.
    const childPid = env.identities.pid()
    const child = reserveDirectorySpawn(
      env.image.handle,
      childPid,
      env.identities.job(),
      pid,
      undefined,
      true,
      "independent",
      "process",
    )
    const childRow = directoryState(child)
    claimOutcome(childRow.signals.outcome, { kind: "exited", code: 7 })
    serveChildConfirmed(env.image.root, child.slot, child.pid)
    const chldClaim = serveClaimSignalfd(env.image, store, ofdId, 2)
    expect(chldClaim.result).toBe(1)
    const cdv = new DataView(chldClaim.replyPayload.buffer, chldClaim.replyPayload.byteOffset)
    expect(cdv.getUint32(SignalfdSiginfoLayout.SIGNO, true)).toBe(Signal.SIGCHLD)
    expect(cdv.getUint32(SignalfdSiginfoLayout.PID, true)).toBe(child.pid)
    // Double-check waitablePendingSignalBits reflects empty after drain.
    expect(waitablePendingSignalBits(parentRow.signals.signalState)).toBe(0n)
    expect(SIGNAL_BLOCKED).toBe(8)
    expect(SIGNAL_PENDING).toBe(4)
  })
})

describe("Slice S2: unified wait engine barrier idle-wait & lost-wake protocol", () => {
  test("Branch 2 (park): 0 idle probes, lost-wake protection for EventNotify, netPollNotify, local pending, and unregistered 10ms cap", () => {
    const park = new Int32Array(new SharedArrayBuffer(4))
    const eventNotify = new Int32Array(new SharedArrayBuffer(4))
    const netNotify = new Int32Array(new SharedArrayBuffer(4))

    // Case A: Idle park with registered adapter waits Infinity, wakes in 1 publication (0 idle probes).
    let ready = false
    let probes = 0
    const waits: number[] = []
    const outA = runUnifiedWaitLoop<string>({
      selectWord: () => ({ kind: WaitWordKind.PARK, word: park }),
      eventNotifyWord: () => eventNotify,
      netPollNotifyWord: () => netNotify,
      probe: () => {
        probes++
        if (ready) return { kind: WaitProbeKind.READY, value: "ok" }
        return { kind: WaitProbeKind.PENDING, waitMs: Infinity, hasUnregisteredAdapter: false }
      },
      wait: (_word, _expected, ms) => {
        waits.push(ms)
        ready = true
        Atomics.add(eventNotify, 0, 1)
        Atomics.add(park, 0, 1)
      },
    })
    expect(outA).toEqual({ status: WaitLoopStatus.READY, value: "ok" })
    expect(waits).toEqual([Infinity])
    expect(probes).toBe(2)

    // Case B: Lost-wake on EventNotify (bumped during probe) skips wait completely!
    let bReady = false
    let bWaits = 0
    const outB = runUnifiedWaitLoop<string>({
      selectWord: () => ({ kind: WaitWordKind.PARK, word: park }),
      eventNotifyWord: () => eventNotify,
      probe: () => {
        if (bReady) return { kind: WaitProbeKind.READY, value: "event-race" }
        // Publication races with probe before park sampling.
        bReady = true
        Atomics.add(eventNotify, 0, 1)
        return { kind: WaitProbeKind.PENDING, waitMs: Infinity, hasUnregisteredAdapter: false }
      },
      wait: () => {
        bWaits++
      },
    })
    expect(outB).toEqual({ status: WaitLoopStatus.READY, value: "event-race" })
    expect(bWaits).toBe(0)

    // Case C: Lost-wake on direct-socket NET_WORD_POLL_NOTIFY skips wait completely!
    let cReady = false
    let cWaits = 0
    const outC = runUnifiedWaitLoop<string>({
      selectWord: () => ({ kind: WaitWordKind.PARK, word: park }),
      netPollNotifyWord: () => netNotify,
      probe: () => {
        if (cReady) return { kind: WaitProbeKind.READY, value: "net-race" }
        cReady = true
        Atomics.add(netNotify, 0, 1)
        return { kind: WaitProbeKind.PENDING, waitMs: Infinity, hasUnregisteredAdapter: false }
      },
      wait: () => {
        cWaits++
      },
    })
    expect(outC).toEqual({ status: WaitLoopStatus.READY, value: "net-race" })
    expect(cWaits).toBe(0)

    // Case D: Unregistered adapter caps sleep to 10ms ONLY when hasUnregisteredAdapter === true.
    let dAttempt = 0
    const dWaits: number[] = []
    const outD = runUnifiedWaitLoop<string>({
      selectWord: () => ({ kind: WaitWordKind.PARK, word: park }),
      probe: () => {
        if (dAttempt++ >= 1) return { kind: WaitProbeKind.READY, value: "unreg" }
        return { kind: WaitProbeKind.PENDING, waitMs: 500, hasUnregisteredAdapter: true }
      },
      wait: (_w, _e, ms) => {
        dWaits.push(ms)
      },
    })
    expect(outD).toEqual({ status: WaitLoopStatus.READY, value: "unreg" })
    expect(dWaits).toEqual([10])

    // Case E: Branch 1 (directoryWake) arms watch kick every pass & supports mid-wait source switch.
    const dirWake = new Int32Array(new SharedArrayBuffer(4))
    let switchPass = 0
    let armedCount = 0
    const wordsSlept: ControlCells[] = []
    const outE = runUnifiedWaitLoop<string>({
      selectWord: () =>
        switchPass === 0
          ? { kind: WaitWordKind.PARK, word: park }
          : { kind: WaitWordKind.DIRECTORY, word: dirWake },
      armWatchKick: () => {
        armedCount++
      },
      probe: () => {
        if (switchPass >= 2) return { kind: WaitProbeKind.READY, value: "switched" }
        return { kind: WaitProbeKind.PENDING, waitMs: Infinity, hasUnregisteredAdapter: false }
      },
      wait: (word) => {
        wordsSlept.push(word)
        switchPass++
      },
    })
    expect(outE).toEqual({ status: WaitLoopStatus.READY, value: "switched" })
    expect(wordsSlept).toEqual([park, dirWake])
    expect(armedCount).toBe(2)
  })

  test("ProcessABI.poll: direct pipe, TTY, child exit, FS_COMPLETION, and secondary pthread staying parked", () => {
    const transport = createWorkerProcessTransport({ capacity: 4 })
    const descriptors = new DescriptorTable()
    const codec: WorkerDescriptorCodec = {
      export() {
        throw new Error("unused")
      },
      import() {
        throw new Error("unused")
      },
      discard() {},
    }
    const owner = createOwnerCommits(transport)
    cleanups.push(() => {
      descriptors.dispose()
      owner.dispose()
    })
    const service = new WorkerProcessClient({
      transport,
      descriptors,
      codec,
      postMessage() {},
    })
    const park = new Int32Array(new SharedArrayBuffer(4))
    const fsSignal = new Int32Array(new SharedArrayBuffer(4))
    const fs = new TestVfs()
    let fsReqReady = false
    const nonblockFs = Object.assign(fs, {
      signal: fsSignal,
      readiness: (id: number) => (id === 9 ? { ready: fsReqReady } : undefined),
    })

    // Direct pipe + TTY-like park-notified stream.
    const pipe = new PipeController({ capacity: 16, wake: park })
    const pipeR = descriptors.open(pipe.retain(service.pid, "read"), (1n << 29n) - 1n, 0n)
    const pipeW = descriptors.open(pipe.retain(service.pid, "write"), (1n << 29n) - 1n, 0n)

    let ttyReadable = false
    const ttyStream: Stream = {
      kind: NodeKinds.TERMINAL,
      read: () => 0,
      write: () => 0,
      tryRead: () => 0,
      tryWrite: () => 0,
      readiness: (): Readiness => ({ readable: ttyReadable, writable: true, hangup: false }),
      hasLocalPending: () => ttyReadable,
      notification: park,
    }
    const ttyFd = descriptors.open(ttyStream, (1n << 29n) - 1n, 0n)

    const memory = new WebAssembly.Memory({ initial: 1 })
    const waitCalls: { word: ControlCells; ms: number }[] = []
    let onWait: (() => void) | undefined
    const abi = new ProcessABI({
      processIdentity: service.processIdentity,
      memory,
      descriptors,
      fs: nonblockFs,
      pid: service.pid,
      service,
      signals: service.signals,
      wake: service.wake,
      park,
      wait(ms, word) {
        waitCalls.push({ word, ms })
        onWait?.()
      },
    })

    const runPoll = (kind: number, id: number, timeout: number) => {
      const dv = new DataView(memory.buffer)
      dv.setUint32(256, kind, true)
      dv.setUint32(260, id, true)
      dv.setBigUint64(264, 99n, true)
      return abi.imports.poll!(256, 1, timeout, 512)
    }

    // 1. Direct pipe: 0 idle probes, wakes on 1 write.
    waitCalls.length = 0
    onWait = () => {
      const w = descriptors.get(pipeW)!.resource as Stream
      w.write([new Uint8Array([42])])
    }
    expect(runPoll(PollKind.FD_READ, pipeR, -1)).toBe(1)
    expect(waitCalls.length).toBe(1)
    expect(waitCalls[0]!.word).toBe(park)

    // 2. TTY: 0 idle probes, wakes on 1 TTY input publication.
    waitCalls.length = 0
    onWait = () => {
      ttyReadable = true
      Atomics.add(park, 0, 1)
    }
    expect(runPoll(PollKind.FD_READ, ttyFd, -1)).toBe(1)
    expect(waitCalls.length).toBe(1)
    expect(waitCalls[0]!.word).toBe(park)

    // 3. FS_COMPLETION: wakes on fsSignal publication.
    waitCalls.length = 0
    onWait = () => {
      fsReqReady = true
      Atomics.add(fsSignal, 0, 1)
    }
    expect(runPoll(PollKind.FS_COMPLETION, 9, -1)).toBe(1)
    expect(waitCalls.length).toBe(1)
    expect(waitCalls[0]!.word).toBe(fsSignal)

    // 4. Child exit (directoryWake): uses service.wake (Branch 1).
    let childExited = false
    const dirService = Object.assign(Object.create(service), {
      wake: service.wake,
      childExited: () => childExited,
    })
    const dirAbi = new ProcessABI({
      processIdentity: service.processIdentity,
      memory,
      descriptors,
      fs: nonblockFs,
      pid: service.pid,
      service: dirService,
      signals: service.signals,
      wake: service.wake,
      park,
      wait(ms, word) {
        waitCalls.push({ word, ms })
        childExited = true
        Atomics.add(service.wake, 0, 1)
      },
    })
    waitCalls.length = 0
    const dv = new DataView(memory.buffer)
    dv.setUint32(256, PollKind.CHILD_EXIT, true)
    dv.setUint32(260, 123, true)
    dv.setBigUint64(264, 1n, true)
    expect(dirAbi.imports.poll!(256, 1, -1, 512)).toBe(1)
    expect(waitCalls.length).toBe(1)
    expect(waitCalls[0]!.word).toBe(service.wake)

    // 5. Secondary pthread polling a signalfd with a blocked matching signal must stay parked.
    const usr1Bit = 1n << BigInt(Signal.SIGUSR1 - 1)
    controlStore(service.signals.signalState, Signal.SIGUSR1, SIGNAL_BLOCKED | SIGNAL_PENDING)
    const secWaitCalls: { word: ControlCells; ms: number }[] = []
    let secNow = 0
    const secSignalfd: Stream = {
      kind: NodeKinds.DEVICE,
      read: () => -EAGAIN,
      write: () => -EINVAL,
      readiness: () => ({ readable: false, writable: false, hangup: false, poll: 0 }),
      hasLocalPending: () =>
        // Mirrors SignalfdStream: secondary pthreads (PROCESS_WIDE) return false even when blocked signal is pending.
        (SignalClaim.PROCESS_WIDE as string) === SignalClaim.MAIN &&
        (waitablePendingSignalBits(service.signals.signalState) & usr1Bit) !== 0n,
      registerWake: () => () => {},
    }
    const secSfdFd = descriptors.open(secSignalfd, EVENT_FD_WASI_RIGHTS, 0n)
    const secAbi = new ProcessABI({
      processIdentity: service.processIdentity,
      memory,
      descriptors,
      fs: nonblockFs,
      pid: service.pid,
      service,
      signals: service.signals,
      signalClaim: SignalClaim.PROCESS_WIDE,
      wake: service.wake,
      park,
      now: () => secNow,
      wait(ms, word) {
        secWaitCalls.push({ word, ms })
        secNow += 50
      },
    })
    dv.setUint32(256, PollKind.FD_READ, true)
    dv.setUint32(260, secSfdFd, true)
    dv.setBigUint64(264, 7n, true)
    expect(secAbi.imports.poll!(256, 1, 25, 512)).toBe(0)
    expect(secWaitCalls.length).toBe(1)
    expect(secWaitCalls[0]!.word).toBe(park)
    expect(secWaitCalls[0]!.ms).toBe(25)

    // Verify WORD_WATCH_KICK_ARMED constant exported cleanly.
    expect(WORD_WATCH_KICK_ARMED).toBeGreaterThan(0)
    expect(controlLoad(park, 0)).toBeGreaterThan(0)
    controlStore(park, 0, 0)
  })
})

describe("Slice S2: WASI grant attenuation, FDFLAG_NONBLOCK, /proc labels & pinned-close matrix", () => {
  test("narrowed grants return ENOTCAPABLE with zero side effects; FDFLAG_NONBLOCK works live; /proc labels match Linux", async () => {
    const clock = new FakeTimerfdClock()
    const maskStore = new SignalfdMaskStore()
    const deleted: bigint[] = []
    const rig = await createKernelRig({
      timerfdClock: clock.hooks,
      signalfdBridge: {
        setMask: async (ofdId, mask) => {
          maskStore.set(ofdId, mask)
        },
        deleteMask: (ofdId) => {
          deleted.push(ofdId)
          maskStore.delete(ofdId)
        },
      },
    })
    cleanups.push(() => rig.dispose())

    const lane = rig.attachLane()
    const client = new VfsGuestClient({
      laneId: lane.identity.laneId,
      sab: lane.identity.sab,
      doorbellPort: lane.connection.port,
      ownerEpoch: lane.identity.ownerEpoch,
      caller: lane.identity.caller,
      eventNotify: rig.eventNotify,
      eventNotifySlot: lane.eventNotifySlot,
    })
    cleanups.push(() => client.close())

    // Create all 3 event FDs through the real VFS wire opcodes.
    const efdReply = await client.invokeAsync(VfsOpcode.EVENTFD_CREATE, 0, 7n, 0n, 0n)
    expect(efdReply.errno).toBe(0)
    const efdFd = Number(efdReply.res)

    const tfdReply = await client.invokeAsync(
      VfsOpcode.TIMERFD_CREATE,
      0,
      BigInt(TimerfdClockId.MONOTONIC),
      0n,
      0n,
    )
    expect(tfdReply.errno).toBe(0)
    const tfdFd = Number(tfdReply.res)

    const usr1Mask = 1n << BigInt(Signal.SIGUSR1 - 1)
    const sfdReply = await client.invokeAsync(
      VfsOpcode.SIGNALFD_OPEN,
      SignalfdFlag.NONBLOCK,
      -1n,
      usr1Mask,
      0n,
    )
    expect(sfdReply.errno).toBe(0)
    const sfdFd = Number(sfdReply.res)
    const sfdOfdId = new DataView(
      sfdReply.payload.buffer,
      sfdReply.payload.byteOffset,
    ).getBigUint64(0, true)

    // Verify /proc/<pid>/fd/N link text from the authoritative kernel table.
    const proc = rig.processTable.requireProcess(lane.identity.contextKey)
    const linkText = async (fd: number) =>
      new TextDecoder().decode(
        await descriptorLinkText(proc.fds.require(fd).ofd.resource, {
          openFilePath: async () => undefined,
          memfdName: () => undefined,
          ttyTable: undefined,
        }),
      )
    expect(await linkText(efdFd)).toBe(EventFdProcLabel.EVENTFD)
    expect(await linkText(tfdFd)).toBe(EventFdProcLabel.TIMERFD)
    expect(await linkText(sfdFd)).toBe(EventFdProcLabel.SIGNALFD)

    const invokeGranted = async (
      fd: number,
      right: bigint,
      opcode: number,
      flags: number,
      arg0: bigint,
      arg1: bigint,
      arg2: bigint,
      payload?: Uint8Array,
    ) => {
      try {
        return await client.withGrantRights([{ fd, right, anyOf: false }], () =>
          client.invokeAsync(opcode, flags, arg0, arg1, arg2, payload),
        )
      } finally {
        Atomics.store(client.view.ctrl, WORD_CALL_HOLD, CallHold.NONE)
      }
    }

    // Arm timerfd for 5s so gettime has live values.
    const armPayload = new Uint8Array(40)
    const armDv = new DataView(armPayload.buffer)
    armDv.setBigInt64(16, 5n, true)
    armDv.setBigInt64(32, clock.monoOriginNs, true)
    const armed = await invokeGranted(
      tfdFd,
      RIGHT_FD_FDSTAT_SET_FLAGS,
      VfsOpcode.TIMERFD_SETTIME,
      0,
      BigInt(tfdFd),
      0n,
      0n,
      armPayload,
    )
    expect(armed.errno).toBe(0)

    // Verify live O_NONBLOCK toggle via FCNTL_FD F_SETFL / F_GETFL (STATUS_FLAG_NONBLOCK).
    const flBefore = await client.invokeAsync(
      VfsOpcode.FCNTL_FD,
      FcntlFdCmd.F_GETFL,
      BigInt(efdFd),
      0n,
      0n,
    )
    expect((Number(flBefore.res) & STATUS_FLAG_NONBLOCK) === 0).toBe(true)
    const setFl = await invokeGranted(
      efdFd,
      RIGHT_FD_FDSTAT_SET_FLAGS,
      VfsOpcode.FCNTL_FD,
      FcntlFdCmd.F_SETFL,
      BigInt(efdFd),
      BigInt(STATUS_FLAG_NONBLOCK),
      0n,
    )
    expect(setFl.errno).toBe(0)
    const flAfter = await client.invokeAsync(
      VfsOpcode.FCNTL_FD,
      FcntlFdCmd.F_GETFL,
      BigInt(efdFd),
      0n,
      0n,
    )
    expect((Number(flAfter.res) & STATUS_FLAG_NONBLOCK) !== 0).toBe(true)
    expect(FDFLAG_NONBLOCK).toBe(4)

    // Updating existing signalfd with flags=0 must NOT strip O_NONBLOCK!
    const usr2Mask = 1n << BigInt(Signal.SIGUSR2 - 1)
    const updated = await invokeGranted(
      sfdFd,
      RIGHT_FD_FDSTAT_SET_FLAGS,
      VfsOpcode.SIGNALFD_OPEN,
      0,
      BigInt(sfdFd),
      usr2Mask,
      0n,
    )
    expect(updated.errno).toBe(0)
    expect(proc.fds.require(sfdFd).ofd.nonBlock).toBe(true)
    expect(maskStore.get(sfdOfdId)).toBe(usr2Mask)

    // Narrowed/attenuated WASI grant checks via DUP with attenuate flag (bit 1):
    const dupAttenuated = async (srcFd: number, rights: bigint) => {
      const rep = await client.invokeAsync(VfsOpcode.DUP, 2, BigInt(srcFd), 0n, rights)
      expect(rep.errno).toBe(0)
      return Number(rep.res)
    }

    // 1. Eventfd alias missing RIGHT_FD_READ (only WRITE | STAT): read & poll -> ENOTCAPABLE without consuming counter!
    const efdWriteOnly = await dupAttenuated(efdFd, RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET)
    const badRead = await invokeGranted(
      efdWriteOnly,
      RIGHT_FD_READ,
      VfsOpcode.EVENTFD_READ,
      0,
      BigInt(efdWriteOnly),
      0n,
      0n,
    )
    expect(badRead.errno).toBe(Errno.ENOTCAPABLE)
    const badPoll = await invokeGranted(
      efdWriteOnly,
      RIGHT_POLL_FD_READWRITE,
      VfsOpcode.EVENT_FD_POLL,
      0,
      BigInt(efdWriteOnly),
      0n,
      0n,
    )
    expect(badPoll.errno).toBe(Errno.ENOTCAPABLE)
    // Counter untouched (still 7n)!
    const goodRead = await invokeGranted(
      efdFd,
      RIGHT_FD_READ,
      VfsOpcode.EVENTFD_READ,
      0,
      BigInt(efdFd),
      0n,
      0n,
    )
    expect(goodRead.errno).toBe(0)
    expect(goodRead.res).toBe(7n)

    // 2. Eventfd alias missing RIGHT_FD_WRITE: write -> ENOTCAPABLE with zero side effects.
    const efdReadOnly = await dupAttenuated(efdFd, RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE)
    const badWrite = await invokeGranted(
      efdReadOnly,
      RIGHT_FD_WRITE,
      VfsOpcode.EVENTFD_WRITE,
      0,
      BigInt(efdReadOnly),
      3n,
      0n,
    )
    expect(badWrite.errno).toBe(Errno.ENOTCAPABLE)
    const emptyRead = await invokeGranted(
      efdReadOnly,
      RIGHT_FD_READ,
      VfsOpcode.EVENTFD_READ,
      0,
      BigInt(efdReadOnly),
      0n,
      0n,
    )
    expect(emptyRead.errno).toBe(Errno.EAGAIN)

    // 3. Timerfd alias missing RIGHT_FD_FDSTAT_SET_FLAGS: settime -> ENOTCAPABLE, timer stays armed!
    const tfdReadOnly = await dupAttenuated(tfdFd, RIGHT_FD_READ)
    const disarmPayload = new Uint8Array(40)
    const badSettime = await invokeGranted(
      tfdReadOnly,
      RIGHT_FD_FDSTAT_SET_FLAGS,
      VfsOpcode.TIMERFD_SETTIME,
      0,
      BigInt(tfdReadOnly),
      0n,
      0n,
      disarmPayload,
    )
    expect(badSettime.errno).toBe(Errno.ENOTCAPABLE)
    const goodGettime = await invokeGranted(
      tfdReadOnly,
      RIGHT_FD_READ,
      VfsOpcode.TIMERFD_GETTIME,
      0,
      BigInt(tfdReadOnly),
      0n,
      0n,
    )
    expect(goodGettime.errno).toBe(0)
    expect(
      new DataView(goodGettime.payload.buffer, goodGettime.payload.byteOffset).getBigInt64(
        16,
        true,
      ),
    ).toBe(5n)

    // 4. Timerfd alias missing RIGHT_FD_READ: gettime & read -> ENOTCAPABLE.
    const tfdSetOnly = await dupAttenuated(tfdFd, RIGHT_FD_FDSTAT_SET_FLAGS)
    const badGettime = await invokeGranted(
      tfdSetOnly,
      RIGHT_FD_READ,
      VfsOpcode.TIMERFD_GETTIME,
      0,
      BigInt(tfdSetOnly),
      0n,
      0n,
    )
    expect(badGettime.errno).toBe(Errno.ENOTCAPABLE)
    const badTfdRead = await invokeGranted(
      tfdSetOnly,
      RIGHT_FD_READ,
      VfsOpcode.TIMERFD_READ,
      0,
      BigInt(tfdSetOnly),
      0n,
      0n,
    )
    expect(badTfdRead.errno).toBe(Errno.ENOTCAPABLE)

    // 5. Signalfd alias missing RIGHT_FD_FDSTAT_SET_FLAGS: mask update -> ENOTCAPABLE, mask unchanged!
    const sfdReadOnly = await dupAttenuated(sfdFd, RIGHT_FD_READ)
    const badSfdUpdate = await invokeGranted(
      sfdReadOnly,
      RIGHT_FD_FDSTAT_SET_FLAGS,
      VfsOpcode.SIGNALFD_OPEN,
      0,
      BigInt(sfdReadOnly),
      usr1Mask,
      0n,
    )
    expect(badSfdUpdate.errno).toBe(Errno.ENOTCAPABLE)
    expect(maskStore.get(sfdOfdId)).toBe(usr2Mask)

    // Close all fds and verify signalfd deleteMask runs exactly once on final release.
    for (const fd of [
      efdWriteOnly,
      efdReadOnly,
      tfdReadOnly,
      tfdSetOnly,
      sfdReadOnly,
      efdFd,
      tfdFd,
      sfdFd,
    ]) {
      const closed = await client.invokeAsync(VfsOpcode.CLOSE, 0, BigInt(fd), 0n, 0n)
      expect(closed.errno).toBe(0)
    }
    await proc.fds.reclaimed()
    expect(deleted).toEqual([sfdOfdId])
    expect(EAGAIN).toBe(6)
    expect(EBADF).toBe(8)
    expect(EINVAL).toBe(28)
    expect(ENOTCAPABLE).toBe(76)
    expect(EPERM).toBe(63)
    expect(TimerfdCreateFlag.NONBLOCK).toBeGreaterThan(0)
  })

  test("pinned-close matrix: dup2 replacement, O_CLOEXEC exec, discarded SCM_RIGHTS, and process exit with active ioPin", async () => {
    const clock = new FakeTimerfdClock()
    const rig = await createKernelRig({ timerfdClock: clock.hooks })
    cleanups.push(() => rig.dispose())

    const lane = rig.attachLane()
    const proc = rig.processTable.requireProcess(lane.identity.contextKey)
    let finalizedCount = 0
    const tfdState = createTimerfdState(TimerfdClockId.MONOTONIC, 0, clock.hooks)
    const ofd = new CanonicalOfd(
      { kind: OfdResourceKind.TIMERFD, state: tfdState },
      {
        nonBlock: false,
        onFinalRelease: () => {
          finalizedCount++
          tfdState.closed = true
        },
      },
    )
    timerfdSettime(
      tfdState,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 1n, valueNsec: 0 },
      clock.monoOriginNs,
    )
    const savedCb = clock.timers[0]!.cb

    // Install at fdA (non-cloexec) and dup to fdB (cloexec).
    const fdA = proc.fds.install(
      ofd,
      endpointInstallOptions(ofd.resource, { base: EVENT_FD_WASI_RIGHTS, inheriting: 0n }, false),
    )
    const fdB = proc.fds.dup(fdA, { cloexec: true })

    // 1. O_CLOEXEC exec drops fdB, keeps fdA in successor table.
    const succ = rig.processTable.createProcess({
      contextKey: 9999 as CallerContext["contextKey"],
    })
    const reservation = new ExecReservation(proc, { fds: [], streams: [] })
    reservation.populate(succ.fds)
    expect(succ.fds.get(fdA)?.ofd).toBe(ofd)
    expect(succ.fds.get(fdB)).toBeUndefined()
    expect(finalizedCount).toBe(0)

    // 2. Retain fdA for SCM_RIGHTS transfer and then cancel/discard queued rights -> drops ref cleanly.
    const transfers = new SocketTransfers(
      rig.processTable,
      { inherit: async () => ({}) as never, retire: async () => {} } as never,
      {} as never,
      {} as never,
      rig.engine,
    )
    const entryA = proc.fds.require(fdA)
    const retained = await transfers.dispatch({
      type: KernelRequestType.RETAIN_TRANSFER_FDS,
      id: 1,
      params: {
        token: "s2-discard-batch",
        source: {
          context: { contextKey: lane.identity.contextKey, contextIncarnation: proc.incarnation },
          slots: [{ fd: fdA, slotIncarnation: entryA.slotIncarnation }],
        },
      },
    })
    expect(retained.response.ok).toBe(true)
    const released = await transfers.dispatch({
      type: KernelRequestType.RELEASE_TRANSFER_FDS,
      id: 2,
      params: "s2-discard-batch",
    })
    expect(released.response.ok).toBe(true)
    expect(finalizedCount).toBe(0)

    // 3. Replace fdB via installAt with another eventfd -> drops fdB's ref only.
    const replacementOfd = new CanonicalOfd(
      { kind: OfdResourceKind.EVENTFD, state: createEventfdState(0, 0) },
      { nonBlock: false },
    )
    await proc.fds.installAt(
      fdB,
      replacementOfd,
      endpointInstallOptions(
        replacementOfd.resource,
        { base: EVENT_FD_WASI_RIGHTS, inheriting: 0n },
        false,
      ),
    )
    expect(finalizedCount).toBe(0)

    // 4. Pin IO on `ofd`, close process `proc` AND `succ` while `ioPins === 1`:
    //    `finalizeOfdOnce` must NOT fire until `unpinIo()` brings `ioPins` to 0, then fires ONCE!
    ofd.pinIo()
    await proc.fds.closeAll()
    const succClosing = succ.fds.closeAll()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(finalizedCount).toBe(0)
    await ofd.unpinIo()
    await succClosing
    expect(finalizedCount).toBe(1)

    // Late timer callback after final close must be a strict no-op (no wake, no tick).
    clock.setNowMs(2_000)
    savedCb()
    expect(tfdState.ticks).toBe(0n)
    expect(finalizedCount).toBe(1)
  })
})
