import { afterEach, describe, expect, test } from "bun:test"
import { EAGAIN, EINVAL, SUCCESS } from "../core/control/errno.js"
import { DescriptorTable, type Readiness, type Stream } from "../core/descriptors.js"
import type { EventFdFileSystem, FileHandle } from "../core/filesystem.js"
import { NodeKinds } from "../core/node-kinds.js"
import {
  EVENT_FD_WASI_RIGHTS,
  SignalfdSiginfoLayout,
  TimerfdClockId,
} from "../core/wasi/event-fd-constants.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { Wasi } from "../core/wasi.js"
import { ProcessABI } from "../proc/abi.js"
import { runEventfd, runSignalfd, type EventAbiHost } from "../proc/abi/event-streams.js"
import { PollKind } from "../proc/abi/poll.js"
import { controlStore, type ControlCells } from "../proc/control.js"
import {
  createLocalSignalTransport,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalClaim,
  type SignalView,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerDescriptorCodec,
} from "../proc/worker-client.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { FsContextTable, PinWordRegistry } from "../vfs/kernel/index.js"
import { OfdResourceKind } from "../vfs/kernel/ofd.js"
import { createTimerfdState, timerfdGettime, timerfdSettime } from "../vfs/kernel/timerfd.js"
import { allocateVfsIdentity, createIdentityAllocator } from "../vfs/runtime-bridge.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsEventNotifyManager } from "../vfs/transport/event-notify.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { LaneSupervisor } from "../vfs/transport/index.js"
import { EVENT_NOTIFY_BYTES, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js"
import type { CallerContext } from "../vfs/types.js"
import { createOwnerCommits } from "./owner-harness.js"
import { TestVfs } from "./vfs-test-fs.js"

const USER: CallerContext = {
  contextKey: 0 as CallerContext["contextKey"],
  uid: 1000,
  gid: 1000,
  umask: 0o022,
}
const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
const USR2_BIT = 1n << BigInt(Signal.SIGUSR2 - 1)

function wasiPollOneoff(wasi: Wasi): (...args: number[]) => number {
  const fns = (
    wasi as unknown as { functions(): Record<string, (...args: number[]) => number> }
  ).functions()
  return fns.poll_oneoff!
}

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

class EventTestVfs extends TestVfs {
  override readonly events: EventFdFileSystem
  constructor(events: EventFdFileSystem) {
    super()
    this.events = events
  }
}

async function createAttachedKernelLane() {
  const engine = new VfsEngine()
  await engine.mount({
    at: "/",
    driver: new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) }),
    type: "tmpfs",
  })
  const supervisor = new LaneSupervisor()
  const processTable = new FsContextTable(engine)
  const eventNotify = new SharedArrayBuffer(EVENT_NOTIFY_BYTES)
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable, eventNotify })
  const allocator = createIdentityAllocator()
  const identity = allocateVfsIdentity({
    allocator,
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
    caller: USER,
  })
  const admitted = supervisor.registerExternalLane(identity.laneId, identity.sab)
  const channel = new MessageChannel()
  dispatcher.attachLane(admitted.view, channel.port1, {
    caller: identity.caller,
    slotTable: identity.slotTable,
    park: new SharedArrayBuffer(4),
  })
  const client = new VfsGuestClient({
    laneId: identity.laneId,
    sab: identity.sab,
    doorbellPort: channel.port2,
    ownerEpoch: identity.ownerEpoch,
    caller: identity.caller,
    eventNotify,
    eventNotifySlot: dispatcher.eventNotifySlotOf(identity.laneId),
  })
  cleanups.push(async () => {
    client.close()
    channel.port1.close()
    channel.port2.close()
    await dispatcher.close()
  })
  return { engine, supervisor, processTable, dispatcher, identity, client }
}

function makeSyncEventRig(options: {
  readonly eventFdPollImpl?: EventFdFileSystem["eventFdPoll"]
  readonly signalfdInfoImpl?: EventFdFileSystem["signalfdInfo"]
  readonly onUnwatch?: (token: number) => void
  readonly signalClaim?: SignalClaim
  readonly claimSignalfd?: (ofdId: bigint, maxRecords: number) => Uint8Array
}) {
  const descriptors = new DescriptorTable()
  cleanups.push(() => descriptors.dispose())
  const park = new Int32Array(new SharedArrayBuffer(4))
  const eventNotify = new Int32Array(new SharedArrayBuffer(4))
  const localSignals = createLocalSignalTransport()
  const signalView: SignalView = {
    physicalOutcome: localSignals.outcome,
    physicalInterrupt: localSignals.interrupt,
    signals: localSignals,
    spawnDiagnostic: "",
  }
  const memory = new WebAssembly.Memory({ initial: 1 })
  let nextHandle = 100
  let nextToken = 1
  const unwatched: number[] = []
  const events: EventFdFileSystem = {
    eventNotifyWord: () => eventNotify,
    armWatchKick: () => () => {},
    nextWaitToken: () => nextToken++,
    eventfdCreate: () => {
      const h = nextHandle++ as FileHandle
      return { handle: h, fd: h, binding: { handle: h, kernelFd: h, snapshot: undefined } }
    },
    eventfdRead: () => ({ errno: EAGAIN, value: 0n }),
    eventfdWrite: () => 0,
    timerfdCreate: () => {
      const h = nextHandle++ as FileHandle
      return { handle: h, fd: h, binding: { handle: h, kernelFd: h, snapshot: undefined } }
    },
    timerfdSettime: () => ({
      errno: 0,
      intervalSec: 0n,
      intervalNsec: 0,
      valueSec: 0n,
      valueNsec: 0,
    }),
    timerfdGettime: () => ({
      errno: 0,
      intervalSec: 0n,
      intervalNsec: 0,
      valueSec: 0n,
      valueNsec: 0,
    }),
    timerfdRead: () => ({ errno: EAGAIN, value: 0n }),
    signalfdOpen: (_handle, mask) => {
      const h = nextHandle++ as FileHandle
      return {
        handle: h,
        fd: h,
        binding: { handle: h, kernelFd: h, snapshot: undefined },
        ofdId: 1n,
        mask,
      }
    },
    signalfdInfo:
      options.signalfdInfoImpl ?? (() => ({ errno: 0, ofdId: 1n, mask: USR1_BIT, maskEpoch: 1 })),
    eventFdPoll:
      options.eventFdPollImpl ??
      (() => ({ errno: 0, events: 0, ofdId: 1n, mask: USR1_BIT, maskEpoch: 1 })),
    eventFdUnwatch: (token) => {
      unwatched.push(token)
      options.onUnwatch?.(token)
    },
  }
  const fs = new EventTestVfs(events)
  const host: EventAbiHost = {
    fs,
    descriptors,
    signalView,
    signalClaim: options.signalClaim ?? SignalClaim.MAIN,
    park,
    inChildMode: () => false,
    claimSignalfd: options.claimSignalfd,
    view: (ptr, len) => new DataView(memory.buffer, ptr, len),
  }
  return { fs, descriptors, park, eventNotify, signalView, memory, host, unwatched }
}

describe("Slice S2 R1 regressions", () => {
  test("P1 #2: immediate blocking signalfd reads and throwing claims leak zero wait tokens", async () => {
    const { processTable, identity, client } = await createAttachedKernelLane()

    const created = await client.invokeAsync(VfsOpcode.SIGNALFD_OPEN, 0, -1n, USR1_BIT, 0n)
    expect(created.errno).toBe(0)
    const sfdKernelFd = Number(created.res)
    const proc = processTable.requireProcess(identity.contextKey)
    const ofd = proc.fds.require(sfdKernelFd).ofd
    expect(ofd.resource.kind).toBe(OfdResourceKind.SIGNALFD)
    const sfdState = (
      ofd.resource as Extract<typeof ofd.resource, { kind: typeof OfdResourceKind.SIGNALFD }>
    ).state

    // Bridge EventFdFileSystem to real kernel dispatcher asynchronously via pre-invoked token helpers.
    // Use real SignalfdStream.read() wired to a fake sync event adapter that mirrors real kernel
    // signalfdInfo (always enrolling token) and eventFdUnwatch (removing token).
    const activeTokens = new Set<number>()
    let shouldThrow = false
    const rig = makeSyncEventRig({
      signalfdInfoImpl: (_h, token) => {
        if (token !== 0) activeTokens.add(token)
        return { errno: 0, ofdId: ofd.id, mask: USR1_BIT, maskEpoch: 1 }
      },
      onUnwatch: (token) => {
        activeTokens.delete(token)
      },
      claimSignalfd: () => {
        if (shouldThrow) throw new Error("simulated claim failure")
        const rec = new Uint8Array(SignalfdSiginfoLayout.BYTES)
        new DataView(rec.buffer).setUint32(SignalfdSiginfoLayout.SIGNO, Signal.SIGUSR1, true)
        return rec
      },
    })
    new DataView(rig.memory.buffer).setBigUint64(8, USR1_BIT, true)
    const fd = runSignalfd(() => rig.host, -1, 8, 0)
    expect(fd).toBeGreaterThanOrEqual(0)
    const stream = rig.descriptors.get(fd)!.resource as Stream

    // 10 consecutive immediate blocking reads of already-pending signals must leave 0 tokens!
    for (let i = 0; i < 10; i++) {
      const buf = new Uint8Array(SignalfdSiginfoLayout.BYTES)
      expect(stream.read([buf])).toBe(SignalfdSiginfoLayout.BYTES)
      expect(activeTokens.size).toBe(0)
    }
    expect(rig.unwatched.length).toBe(10)

    // Thrown exception inside claimSignalfd must ALSO unwatch its enrolled token!
    shouldThrow = true
    expect(() => stream.read([new Uint8Array(SignalfdSiginfoLayout.BYTES)])).toThrow(
      "simulated claim failure",
    )
    expect(activeTokens.size).toBe(0)
    expect(rig.unwatched.length).toBe(11)

    // Also verify real kernel-side SIGNALFD_INFO + EVENT_FD_UNWATCH leaves 0 retained tokens on ofd.
    for (let i = 1; i <= 10; i++) {
      const info = await client.invokeAsync(
        VfsOpcode.SIGNALFD_INFO,
        0,
        BigInt(sfdKernelFd),
        0n,
        BigInt(i),
      )
      expect(info.errno).toBe(0)
      expect(sfdState.waiterTokens.size).toBe(1)
      const unwatch = await client.invokeAsync(VfsOpcode.EVENT_FD_UNWATCH, 0, BigInt(i), 0n, 0n)
      expect(unwatch.errno).toBe(0)
      expect(sfdState.waiterTokens.size).toBe(0)
    }
  })

  test("P1 #3: same-word dup2 descriptor replacement retires old binding, registers replacement, and wakes on write", () => {
    const park = new Int32Array(new SharedArrayBuffer(4))
    const memory = new WebAssembly.Memory({ initial: 1 })
    let waitCount = 0
    let aRegistered = 0
    let aUnregistered = 0
    let bRegistered = 0
    let bReady = false
    let replaced = false

    let fd = -1
    const wasi = new Wasi({
      fs: new TestVfs(),
      preopens: {},
      args: [],
      env: {},
      stdout() {},
      stderr() {},
      sleep() {},
      park,
      wait(_word, _expected, ms) {
        waitCount++
        // By the time poll_oneoff sleeps, A must be retired and B MUST already be registered!
        expect(aUnregistered).toBe(1)
        expect(bRegistered).toBe(1)
        expect(ms).toBe(Infinity)
        bReady = true
        Atomics.add(park, 0, 1)
      },
    })
    cleanups.push(() => wasi.descriptors.dispose())
    const streamA: Stream = {
      kind: NodeKinds.DEVICE,
      read: () => -EAGAIN,
      write: () => -EINVAL,
      readiness: (): Readiness => {
        // Simulate dup2 replacing empty A with empty B mid-scan on the exact same `park` word!
        if (!replaced) {
          replaced = true
          wasi.descriptors.dupTo(fdB, fd, false)
        }
        return { readable: false, writable: false, hangup: false, poll: 0 }
      },
      registerWake: () => {
        aRegistered++
        return () => {
          aUnregistered++
        }
      },
    }
    const streamB: Stream = {
      kind: NodeKinds.DEVICE,
      read: () => -EAGAIN,
      write: () => -EINVAL,
      readiness: (): Readiness => ({
        readable: bReady,
        writable: false,
        hangup: false,
        poll: bReady ? PollEvent.POLLIN : 0,
      }),
      registerWake: () => {
        bRegistered++
        return () => {}
      },
    }
    const fdB = wasi.descriptors.open(streamB, EVENT_FD_WASI_RIGHTS, 0n)
    fd = wasi.descriptors.open(streamA, EVENT_FD_WASI_RIGHTS, 0n)
    wasi.start({ exports: { memory, _start() {} } } as unknown as WebAssembly.Instance)
    const dv = new DataView(memory.buffer)
    dv.setBigUint64(0, 55n, true)
    dv.setUint8(8, 1) // EVENTTYPE_FD_READ
    dv.setUint32(16, fd, true)
    expect(wasiPollOneoff(wasi)(0, 64, 1, 128)).toBe(SUCCESS)
    expect(dv.getUint32(128, true)).toBe(1)
    expect(aRegistered).toBe(1)
    expect(aUnregistered).toBe(1)
    expect(bRegistered).toBe(1)
    expect(waitCount).toBe(1)

    // 2. Test runtime_proc.poll with the exact same same-word mid-scan replacement!
    const transport = createWorkerProcessTransport({ capacity: 4 })
    const owner = createOwnerCommits(transport)
    cleanups.push(() => owner.dispose())
    const codec: WorkerDescriptorCodec = {
      export() {
        throw new Error("unused")
      },
      import() {
        throw new Error("unused")
      },
      discard() {},
    }
    const service = new WorkerProcessClient({
      transport,
      descriptors: wasi.descriptors,
      codec,
      postMessage() {},
    })
    aRegistered = 0
    aUnregistered = 0
    bRegistered = 0
    bReady = false
    replaced = false
    wasi.descriptors.close(fd)
    const fdA2 = wasi.descriptors.open(streamA, EVENT_FD_WASI_RIGHTS, 0n)
    expect(fdA2).toBe(fd)
    let procWaitCount = 0
    const abi = new ProcessABI({
      processIdentity: service.processIdentity,
      memory,
      descriptors: wasi.descriptors,
      fs: new TestVfs(),
      pid: service.pid,
      service,
      signals: service.signals,
      wake: service.wake,
      park,
      wait(ms) {
        procWaitCount++
        expect(aUnregistered).toBe(1)
        expect(bRegistered).toBe(1)
        expect(ms).toBe(Infinity)
        bReady = true
        Atomics.add(park, 0, 1)
      },
    })
    dv.setUint32(256, PollKind.FD_READ, true)
    dv.setUint32(260, fd, true)
    dv.setBigUint64(264, 77n, true)
    expect(abi.imports.poll!(256, 1, -1, 512)).toBe(1)
    expect(procWaitCount).toBe(1)
  })

  test("P1 #4: readable signalfd with pending signal does not spin write-only or FD_STATE polls", () => {
    const rig = makeSyncEventRig({ signalClaim: SignalClaim.MAIN })
    // Make SIGUSR1 blocked & pending on main thread so SignalfdStream.hasLocalPending() is TRUE!
    controlStore(
      rig.signalView.signals.signalState,
      Signal.SIGUSR1,
      SIGNAL_BLOCKED | SIGNAL_PENDING,
    )
    new DataView(rig.memory.buffer).setBigUint64(8, USR1_BIT, true)
    const sfd = runSignalfd(() => rig.host, -1, 8, 0)
    expect(sfd).toBeGreaterThanOrEqual(0)
    // Prime lastMask via readiness() so hasLocalPending() returns true.
    expect((rig.descriptors.get(sfd)!.resource as Stream).readiness().readable).toBe(true)
    expect((rig.descriptors.get(sfd)!.resource as Stream).hasLocalPending!()).toBe(true)

    const dv = new DataView(rig.memory.buffer)
    // 1. WASI poll_oneoff with EVENTTYPE_FD_WRITE (2) and EVENTTYPE_FD_STATE (3): must park once, zero spin!
    for (const subType of [2, 3]) {
      let waits = 0
      let readinessCalls = 0
      const mem = new WebAssembly.Memory({ initial: 1 })
      const wasi = new Wasi({
        fs: rig.fs,
        preopens: {},
        args: [],
        env: {},
        stdout() {},
        stderr() {},
        sleep() {},
        park: rig.park,
        wait() {
          waits++
        },
        interruptPending: () => waits >= 1,
      })
      cleanups.push(() => wasi.descriptors.dispose())
      const wfd = wasi.descriptors.open(
        rig.descriptors.get(sfd)!.resource as Stream,
        EVENT_FD_WASI_RIGHTS,
        0n,
      )
      const wStream = wasi.descriptors.get(wfd)!.resource as Stream
      const baseReadiness = wStream.readiness
      ;(wStream as { readiness: () => Readiness }).readiness = () => {
        readinessCalls++
        return baseReadiness()
      }
      wasi.start({
        exports: { memory: mem, _start() {} },
      } as unknown as WebAssembly.Instance)
      const wdv = new DataView(mem.buffer)
      wdv.setBigUint64(0, 1n, true)
      wdv.setUint8(8, subType)
      wdv.setUint32(16, wfd, true)
      wasiPollOneoff(wasi)(0, 128, 1, 256)
      expect(wStream.hasLocalPending!()).toBe(true)
      expect(waits).toBe(1)
      expect(readinessCalls).toBe(1)
    }

    // 2. runtime_proc.poll with PollKind.FD_WRITE: must park once, zero spin!
    const baseRigReadiness = (rig.descriptors.get(sfd)!.resource as Stream).readiness
    let procReadinessCalls = 0
    ;(rig.descriptors.get(sfd)!.resource as { readiness: () => Readiness }).readiness = () => {
      procReadinessCalls++
      return baseRigReadiness()
    }
    const transport = createWorkerProcessTransport({ capacity: 4 })
    const owner = createOwnerCommits(transport)
    cleanups.push(() => owner.dispose())
    const codec: WorkerDescriptorCodec = {
      export() {
        throw new Error("unused")
      },
      import() {
        throw new Error("unused")
      },
      discard() {},
    }
    const service = new WorkerProcessClient({
      transport,
      descriptors: rig.descriptors,
      codec,
      postMessage() {},
    })
    let procWaits = 0
    let fakeNow = 0
    const abi = new ProcessABI({
      processIdentity: service.processIdentity,
      memory: rig.memory,
      descriptors: rig.descriptors,
      fs: rig.fs,
      pid: service.pid,
      service,
      signals: service.signals,
      wake: service.wake,
      park: rig.park,
      now: () => fakeNow,
      wait() {
        procWaits++
        fakeNow += 50
      },
    })
    dv.setUint32(256, PollKind.FD_WRITE, true)
    dv.setUint32(260, sfd, true)
    dv.setBigUint64(264, 88n, true)
    expect(abi.imports.poll!(256, 1, 20, 512)).toBe(0)
    expect(procWaits).toBe(1)
    expect(procReadinessCalls).toBe(2)
  })

  test("P1 #5: signalfd readiness revalidates maskEpoch and cannot combine stale mask A with newer signal A after switch to B", () => {
    let pollStep = 0
    let signalState: ControlCells | undefined
    const rig = makeSyncEventRig({
      eventFdPollImpl: () => {
        pollStep++
        if (pollStep === 1) {
          // Step 1: returns old mask USR1 (epoch 1), then BEFORE readiness samples pending bits,
          // simulate another thread switching mask to USR2 (epoch 2) and publishing USR1!
          controlStore(signalState!, Signal.SIGUSR1, SIGNAL_BLOCKED | SIGNAL_PENDING)
          return { errno: 0, events: 0, ofdId: 1n, mask: USR1_BIT, maskEpoch: 1 }
        }
        // Step 2 (epoch revalidation): mask is now USR2 at epoch 2!
        return { errno: 0, events: 0, ofdId: 1n, mask: USR2_BIT, maskEpoch: 2 }
      },
    })
    signalState = rig.signalView.signals.signalState
    new DataView(rig.memory.buffer).setBigUint64(8, USR1_BIT, true)
    const sfd = runSignalfd(() => rig.host, -1, 8, 0)
    const stream = rig.descriptors.get(sfd)!.resource as Stream

    // Readiness MUST reject the stale USR1 match after revalidating epoch 1 -> 2 and return not readable!
    const state = stream.readiness()
    expect(pollStep).toBe(2)
    expect(state.readable).toBe(false)
    expect(state.poll).toBe(0)
  })

  test("P1 #6: blocking eventfd read retains borrowed OFD across dup2 replacement", async () => {
    // Drive KernelDispatcher directly with a real CallScope verifying end-to-end that
    // LaneDescriptors.promote() preserves ofdA across dup2(efdB, efdA).
    const { processTable, identity, client } = await createAttachedKernelLane()

    // Create empty eventfd A (fdA), dup it to fdADup, and create eventfd B with counter=777 (fdB).
    const cA = await client.invokeAsync(VfsOpcode.EVENTFD_CREATE, 0, 0n, 0n, 0n)
    expect(cA.errno).toBe(0)
    const fdA = Number(cA.res)
    const dA = await client.invokeAsync(VfsOpcode.DUP, 0, BigInt(fdA), 0n, 0n)
    expect(dA.errno).toBe(0)
    const fdADup = Number(dA.res)
    const cB = await client.invokeAsync(VfsOpcode.EVENTFD_CREATE, 0, 777n, 0n, 0n)
    expect(cB.errno).toBe(0)
    const fdB = Number(cB.res)

    const proc = processTable.requireProcess(identity.contextKey)
    const incA = proc.fds.require(fdA).slotIncarnation
    const ofdA = proc.fds.require(fdA).ofd
    const ofdB = proc.fds.require(fdB).ofd

    // Hold ONE single grant scope across the blocking read attempts (just as Wasi.fd_read +
    // withBlockingOp + withSingleRight do!).
    const result = await client.withGrantRights(
      [{ fd: fdA, right: EVENT_FD_WASI_RIGHTS, anyOf: false }],
      async () => {
        // Attempt 1: empty ofdA returns EAGAIN, borrows fdA (ofdA) in state.descriptors, enrolls token 1.
        expect(client.holdsDescriptor(fdA)).toBe(true)
        const r1 = await client.invokeAsync(
          VfsOpcode.EVENTFD_READ,
          0,
          BigInt(fdA),
          BigInt(incA),
          1n,
        )
        expect(r1.errno).toBe(Errno.EAGAIN)

        // While blocked: another context/fd replaces fdA with ofdB via dup2 (installAt)!
        // This promotes LaneDescriptors' borrow of ofdA to RETAINED!
        await proc.fds.dup2(fdB, fdA)
        expect(proc.fds.require(fdA).ofd).toBe(ofdB)

        // Write 42n to the surviving duplicate of original ofdA!
        const wA = await client.invokeAsync(VfsOpcode.EVENTFD_WRITE, 0, BigInt(fdADup), 42n, 0n)
        expect(wA.errno).toBe(0)

        // Attempt 2 on the SAME enclosing grant scope MUST resolve through the borrowed ofdA
        // and return 42n (NOT 777n from ofdB and NOT EBADF)!
        const r2 = await client.invokeAsync(
          VfsOpcode.EVENTFD_READ,
          0,
          BigInt(fdA),
          BigInt(incA),
          1n,
        )
        await client.invokeAsync(VfsOpcode.EVENT_FD_UNWATCH, 0, 1n, 0n, 0n)
        return r2
      },
    )
    expect(result.errno).toBe(0)
    expect(result.res).toBe(42n)
    expect(ofdA.isClosed).toBe(false)

    // After the blocking call ends, a fresh read on fdA now sees replacement ofdB (777n)!
    const incBAtA = proc.fds.require(fdA).slotIncarnation
    const afterRead = await client.withGrantRights(
      [{ fd: fdA, right: EVENT_FD_WASI_RIGHTS, anyOf: false }],
      () => client.invokeAsync(VfsOpcode.EVENTFD_READ, 0, BigInt(fdA), BigInt(incBAtA), 0n),
    )
    expect(afterRead.errno).toBe(0)
    expect(afterRead.res).toBe(777n)
  })

  test("P2 #1 & #2: timerfd preserves it_interval on disarm; EventNotify defers SAB and rolls back on pin error", async () => {
    // P2 #1: timerfd preserves it_interval when disarmed with it_value == {0, 0}.
    const timer = createTimerfdState(TimerfdClockId.MONOTONIC, 0, {
      nowNs: () => 1_000_000n,
      monotonicOriginNs: () => 0n,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    timerfdSettime(timer, 0, { intervalSec: 2n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 }, 0n)
    expect(timer.armed).toBe(false)
    expect(timerfdGettime(timer)).toEqual({
      intervalSec: 2n,
      intervalNsec: 0,
      valueSec: 0n,
      valueNsec: 0,
    })
    const prev = timerfdSettime(
      timer,
      0,
      { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 },
      0n,
    )
    expect(prev).toEqual({ intervalSec: 2n, intervalNsec: 0, valueSec: 0n, valueNsec: 0 })

    // P2 #2a: VfsEventNotifyManager defers standalone SAB allocation until needed.
    const manager = new VfsEventNotifyManager(undefined, () => undefined, undefined)
    const charged = new SharedArrayBuffer(EVENT_NOTIFY_BYTES)
    manager.setSab(charged)
    expect(manager.sab).toBe(charged)

    // P2 #2b: activateLane returns eventNotifySlot if pinRegistry.register throws!
    const engine = new VfsEngine()
    await engine.mount({
      at: "/",
      driver: new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) }),
      type: "tmpfs",
    })
    const supervisor = new LaneSupervisor()
    const failingPins = new PinWordRegistry()
    failingPins.register = () => {
      throw new Error("simulated pin registration failure")
    }
    const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
      pinRegistry: failingPins,
      eventNotify: charged,
    })
    const allocator = createIdentityAllocator()
    const id = allocateVfsIdentity({
      allocator,
      ownerEpoch: 1,
      rootRevocation: new SharedArrayBuffer(4),
      caller: USER,
    })
    const admitted = supervisor.registerExternalLane(id.laneId, id.sab)
    const ch = new MessageChannel()
    cleanups.push(async () => {
      ch.port1.close()
      ch.port2.close()
      await dispatcher.close()
    })
    expect(() =>
      dispatcher.attachLane(admitted.view, ch.port1, {
        caller: id.caller,
        slotTable: id.slotTable,
      }),
    ).toThrow("simulated pin registration failure")
    // Verify slot 0 was returned on pin registration failure by attaching a healthy lane next.
    failingPins.register = PinWordRegistry.prototype.register
    const next = allocateVfsIdentity({
      allocator,
      ownerEpoch: 1,
      rootRevocation: new SharedArrayBuffer(4),
      caller: USER,
    })
    const a = supervisor.registerExternalLane(next.laneId, next.sab)
    const c = new MessageChannel()
    cleanups.push(() => {
      c.port1.close()
      c.port2.close()
    })
    dispatcher.attachLane(a.view, c.port1, { caller: next.caller, slotTable: next.slotTable })
    expect(dispatcher.eventNotifySlotOf(next.laneId)).toBe(0)
  })

  test("P2 #3: real secondary pthread SignalfdStream stays parked on poll_oneoff with blocked matching signal", () => {
    const rig = makeSyncEventRig({ signalClaim: SignalClaim.PROCESS_WIDE })
    controlStore(
      rig.signalView.signals.signalState,
      Signal.SIGUSR1,
      SIGNAL_BLOCKED | SIGNAL_PENDING,
    )
    new DataView(rig.memory.buffer).setBigUint64(8, USR1_BIT, true)
    const sfd = runSignalfd(() => rig.host, -1, 8, 0)
    const stream = rig.descriptors.get(sfd)!.resource as Stream
    expect(stream.readiness().readable).toBe(false)
    expect(stream.hasLocalPending!()).toBe(false)

    let waits = 0
    const wasi = new Wasi({
      fs: rig.fs,
      preopens: {},
      args: [],
      env: {},
      stdout() {},
      stderr() {},
      sleep() {},
      park: rig.park,
      wait() {
        waits++
      },
      interruptPending: () => waits >= 1,
    })
    cleanups.push(() => wasi.descriptors.dispose())
    const wfd = wasi.descriptors.open(stream, EVENT_FD_WASI_RIGHTS, 0n)
    wasi.start({ exports: { memory: rig.memory, _start() {} } } as unknown as WebAssembly.Instance)
    const dv = new DataView(rig.memory.buffer)
    dv.setBigUint64(0, 1n, true)
    dv.setUint8(8, 1) // EVENTTYPE_FD_READ
    dv.setUint32(16, wfd, true)
    wasiPollOneoff(wasi)(0, 64, 1, 128)
    expect(waits).toBe(1)

    // Keep runEventfd exercised as well.
    expect(runEventfd(() => rig.host, 0, 0)).toBeGreaterThanOrEqual(0)
  })
})
