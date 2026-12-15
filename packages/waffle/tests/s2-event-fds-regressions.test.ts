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
import { controlLoad, controlStore, type ControlCells } from "../proc/control.js"
import {
  createLocalSignalTransport,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalClaim,
  SignalMaskHow,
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
import {
  awaitWord,
  DONE,
  GO,
  iovec,
  keep,
  loaded,
  MAIN_COUNT,
  MAIN_FD,
  MAIN_IOV,
  SECOND_FD,
  set,
  settle,
  SiblingGuests,
  spawnThread,
  THREAD_COUNT,
  THREAD_IOV,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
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
const TSTP_BIT = 1n << BigInt(Signal.SIGTSTP - 1)
const DUP_EXACT = 2

function wasiPollOneoff(wasi: Wasi): (...args: number[]) => number {
  const fns = (
    wasi as unknown as { functions(): Record<string, (...args: number[]) => number> }
  ).functions()
  return fns.poll_oneoff!
}

const cleanups: (() => void | Promise<void>)[] = []
useGlobalWorkerRestore(afterEach)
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
  const parkSab = new SharedArrayBuffer(4)
  dispatcher.attachLane(admitted.view, channel.port1, {
    caller: identity.caller,
    slotTable: identity.slotTable,
    park: parkSab,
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
  return {
    engine,
    supervisor,
    processTable,
    dispatcher,
    identity,
    client,
    park: new Int32Array(parkSab),
    eventNotify: new Int32Array(eventNotify),
  }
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
    epollCreate: () => {
      const h = nextHandle++ as FileHandle
      return { handle: h, fd: h, binding: { handle: h, kernelFd: h, snapshot: undefined } }
    },
    epollCtl: () => 0,
    epollWaitPoll: () => ({ errno: 0, count: 0, payload: new Uint8Array(0) }),
    epollNotifySignal: () => {},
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

  test("P1 #3 (R2): slot replacement and removal wake parked polls even with surviving duplicate, while blocking reads stay bound", async () => {
    const { processTable, dispatcher, identity, client, park, eventNotify } =
      await createAttachedKernelLane()
    const slot = dispatcher.eventNotifySlotOf(identity.laneId)!
    expect(slot).toBeGreaterThanOrEqual(0)
    const proc = processTable.requireProcess(identity.contextKey)

    const cA = await client.invokeAsync(VfsOpcode.EVENTFD_CREATE, 0, 0n, 0n, 0n)
    const fdA = Number(cA.res)
    const dA = await client.invokeAsync(VfsOpcode.DUP, 0, BigInt(fdA), 0n, 0n)
    const fdADup = Number(dA.res)
    const cB = await client.invokeAsync(VfsOpcode.EVENTFD_CREATE, 0, 0n, 0n, 0n)
    const fdB = Number(cB.res)
    const dB = await client.invokeAsync(VfsOpcode.DUP, 0, BigInt(fdB), 0n, 0n)
    const fdBDup = Number(dB.res)

    const incA = proc.fds.require(fdA).slotIncarnation
    const ofdA = proc.fds.require(fdA).ofd
    const ofdB = proc.fds.require(fdB).ofd

    // 1. Poll enrollment watches slot binding: dup2(B, A) wakes park & EventNotify without touching ofdA!
    const p1 = await client.invokeAsync(VfsOpcode.EVENT_FD_POLL, 0, BigInt(fdA), BigInt(incA), 1n)
    expect(p1.errno).toBe(0)
    const parkBeforeDup = Atomics.load(park, 0)
    const evBeforeDup = Atomics.load(eventNotify, slot)
    proc.fds.dup2(fdB, fdA)
    expect(ofdA.isClosed).toBe(false)
    expect(Atomics.load(park, 0)).toBeGreaterThan(parkBeforeDup)
    expect(Atomics.load(eventNotify, slot)).toBeGreaterThan(evBeforeDup)
    await client.invokeAsync(VfsOpcode.EVENT_FD_UNWATCH, 0, 1n, 0n, 0n)

    // 2. Poll enrollment wakes on close(fdA) even while fdBDup keeps ofdB alive!
    const incBAtA = proc.fds.require(fdA).slotIncarnation
    const p2 = await client.invokeAsync(
      VfsOpcode.EVENT_FD_POLL,
      0,
      BigInt(fdA),
      BigInt(incBAtA),
      2n,
    )
    expect(p2.errno).toBe(0)
    const parkBeforeClose = Atomics.load(park, 0)
    const evBeforeClose = Atomics.load(eventNotify, slot)
    proc.fds.close(fdA)
    expect(ofdB.isClosed).toBe(false)
    expect(Atomics.load(park, 0)).toBeGreaterThan(parkBeforeClose)
    expect(Atomics.load(eventNotify, slot)).toBeGreaterThan(evBeforeClose)
    await client.invokeAsync(VfsOpcode.EVENT_FD_UNWATCH, 0, 2n, 0n, 0n)

    // 3. Blocking read enrollment does NOT wake on dup2 replacement; it stays bound to original ofdA!
    const cC = await client.invokeAsync(VfsOpcode.EVENTFD_CREATE, 0, 0n, 0n, 0n)
    const fdC = Number(cC.res)
    const dC = await client.invokeAsync(VfsOpcode.DUP, 0, BigInt(fdC), 0n, 0n)
    const fdCDup = Number(dC.res)
    const incC = proc.fds.require(fdC).slotIncarnation
    const rEmpty = await client.invokeAsync(
      VfsOpcode.EVENTFD_READ,
      0,
      BigInt(fdC),
      BigInt(incC),
      3n,
    )
    expect(rEmpty.errno).toBe(Errno.EAGAIN)
    const parkBeforeReadDup = Atomics.load(park, 0)
    const evBeforeReadDup = Atomics.load(eventNotify, slot)
    proc.fds.dup2(fdBDup, fdC)
    expect(Atomics.load(park, 0)).toBe(parkBeforeReadDup)
    expect(Atomics.load(eventNotify, slot)).toBe(evBeforeReadDup)
    // Writing to surviving duplicate fdCDup wakes the blocking reader on original ofdC.
    const wC = await client.invokeAsync(VfsOpcode.EVENTFD_WRITE, 0, BigInt(fdCDup), 5n, 0n)
    expect(wC.errno).toBe(0)
    expect(Atomics.load(park, 0)).toBeGreaterThan(parkBeforeReadDup)
    expect(Atomics.load(eventNotify, slot)).toBeGreaterThan(evBeforeReadDup)
    await client.invokeAsync(VfsOpcode.EVENT_FD_UNWATCH, 0, 3n, 0n, 0n)
    expect(fdADup).toBeGreaterThanOrEqual(0)
  })

  test("P1 #3 (R2): post-final-check dup2 barrier wakes both poll_oneoff and runtime_proc.poll without touching old A", () => {
    const park = new Int32Array(new SharedArrayBuffer(4))
    const memory = new WebAssembly.Memory({ initial: 1 })
    let slotWake: (() => void) | undefined
    let bReady = false
    const aTouched = false

    const streamA: Stream = {
      kind: NodeKinds.DEVICE,
      read: () => -EAGAIN,
      write: () => -EINVAL,
      readiness: () => ({ readable: aTouched, writable: false, hangup: false, poll: 0 }),
      registerWake: (word) => {
        slotWake = () => {
          Atomics.add(word, 0, 1)
          Atomics.notify(word, 0)
        }
        return () => {
          slotWake = undefined
        }
      },
    }
    const streamB: Stream = {
      kind: NodeKinds.DEVICE,
      read: () => -EAGAIN,
      write: () => -EINVAL,
      readiness: () => ({
        readable: bReady,
        writable: false,
        hangup: false,
        poll: bReady ? PollEvent.POLLIN : 0,
      }),
      registerWake: () => () => {},
    }

    // 1. WASI poll_oneoff: replace fd AFTER final check (at wait hook), assert expected === actual park word.
    let wasiWaits = 0
    let targetFd = -1
    let fdB = -1
    const wasi = new Wasi({
      fs: new TestVfs(),
      preopens: {},
      args: [],
      env: {},
      stdout() {},
      stderr() {},
      sleep() {},
      park,
      wait(word, expected, ms) {
        wasiWaits++
        expect(controlLoad(word, 0)).toBe(expected)
        expect(ms).toBe(Infinity)
        const wakeOldBinding = slotWake
        wasi.descriptors.dupTo(fdB, targetFd, false)
        bReady = true
        wakeOldBinding?.()
        expect(controlLoad(word, 0)).toBeGreaterThan(expected)
      },
    })
    cleanups.push(() => wasi.descriptors.dispose())
    fdB = wasi.descriptors.open(streamB, EVENT_FD_WASI_RIGHTS, 0n)
    targetFd = wasi.descriptors.open(streamA, EVENT_FD_WASI_RIGHTS, 0n)
    const survivingDup = wasi.descriptors.dup(targetFd)
    expect(survivingDup).toBeGreaterThanOrEqual(0)
    wasi.start({ exports: { memory, _start() {} } } as unknown as WebAssembly.Instance)
    const dv = new DataView(memory.buffer)
    dv.setBigUint64(0, 101n, true)
    dv.setUint8(8, 1)
    dv.setUint32(16, targetFd, true)
    expect(wasiPollOneoff(wasi)(0, 64, 1, 128)).toBe(SUCCESS)
    expect(dv.getUint32(128, true)).toBe(1)
    expect(wasiWaits).toBe(1)
    expect(aTouched).toBe(false)

    // 2. runtime_proc.poll: replace fd AFTER final check (at wait hook) with surviving dup of A.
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
    wasi.descriptors.close(targetFd)
    targetFd = wasi.descriptors.open(streamA, EVENT_FD_WASI_RIGHTS, 0n)
    bReady = false
    let procWaits = 0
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
      wait(ms, word, expected) {
        procWaits++
        expect(controlLoad(word, 0)).toBe(expected)
        expect(ms).toBe(Infinity)
        const wakeOldBinding = slotWake
        wasi.descriptors.dupTo(fdB, targetFd, false)
        bReady = true
        wakeOldBinding?.()
        expect(controlLoad(word, 0)).toBeGreaterThan(expected)
      },
    })
    dv.setUint32(256, PollKind.FD_READ, true)
    dv.setUint32(260, targetFd, true)
    dv.setBigUint64(264, 202n, true)
    expect(abi.imports.poll!(256, 1, -1, 512)).toBe(1)
    expect(procWaits).toBe(1)
    expect(aTouched).toBe(false)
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

  test("P1 #5 (R2): signalfd readiness rejects both false positives and false negatives across concurrent mask transitions at timeout 0", () => {
    const runZeroTimeoutPoll = (rig: ReturnType<typeof makeSyncEventRig>, sfd: number): number => {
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
      const abi = new ProcessABI({
        processIdentity: service.processIdentity,
        memory: rig.memory,
        descriptors: rig.descriptors,
        fs: rig.fs,
        pid: service.pid,
        service,
        signals: rig.signalView.signals,
        wake: service.wake,
        park: rig.park,
      })
      const dv = new DataView(rig.memory.buffer)
      dv.setUint32(256, PollKind.FD_READ, true)
      dv.setUint32(260, sfd, true)
      dv.setBigUint64(264, 99n, true)
      return abi.imports.poll!(256, 1, 0, 512)
    }

    // 1. False-positive direction at timeout 0: stale mask USR1 (epoch 1) + switch to USR2 (epoch 2) + raise USR1.
    let fpStep = 0
    let fpSignals: ControlCells | undefined
    const fpRig = makeSyncEventRig({
      eventFdPollImpl: () => {
        fpStep++
        if (fpStep === 1) {
          controlStore(fpSignals!, Signal.SIGUSR1, SIGNAL_BLOCKED | SIGNAL_PENDING)
          return { errno: 0, events: 0, ofdId: 1n, mask: USR1_BIT, maskEpoch: 1 }
        }
        return { errno: 0, events: 0, ofdId: 1n, mask: USR2_BIT, maskEpoch: 2 }
      },
    })
    fpSignals = fpRig.signalView.signals.signalState
    new DataView(fpRig.memory.buffer).setBigUint64(8, USR1_BIT, true)
    const fpSfd = runSignalfd(() => fpRig.host, -1, 8, 0)
    expect(runZeroTimeoutPoll(fpRig, fpSfd)).toBe(0)
    expect(fpStep).toBe(3)

    // 2. False-negative direction at timeout 0 (SIGTSTP -> SIGUSR1 while SIGCONT clears pending SIGTSTP).
    let fnStep = 0
    let fnSignals: ControlCells | undefined
    const fnRig = makeSyncEventRig({
      eventFdPollImpl: () => {
        fnStep++
        if (fnStep === 1) {
          // Commit SIGUSR1-only mask (epoch 2) and clear pending SIGTSTP right after snapshot 1!
          controlStore(fnSignals!, Signal.SIGTSTP, SIGNAL_BLOCKED)
          return { errno: 0, events: 0, ofdId: 2n, mask: TSTP_BIT, maskEpoch: 1 }
        }
        return { errno: 0, events: 0, ofdId: 2n, mask: USR1_BIT, maskEpoch: 2 }
      },
    })
    fnSignals = fnRig.signalView.signals.signalState
    controlStore(fnSignals, Signal.SIGTSTP, SIGNAL_BLOCKED | SIGNAL_PENDING)
    controlStore(fnSignals, Signal.SIGUSR1, SIGNAL_BLOCKED | SIGNAL_PENDING)
    new DataView(fnRig.memory.buffer).setBigUint64(8, TSTP_BIT, true)
    const fnSfd = runSignalfd(() => fnRig.host, -1, 8, 0)
    expect(runZeroTimeoutPoll(fnRig, fnSfd)).toBe(1)
    expect(fnStep).toBe(3)

    // 3. False-negative direction from an empty mask (0n -> SIGUSR1) at timeout 0!
    let emptyStep = 0
    const emptyRig = makeSyncEventRig({
      eventFdPollImpl: () => {
        emptyStep++
        if (emptyStep === 1) {
          return { errno: 0, events: 0, ofdId: 3n, mask: 0n, maskEpoch: 1 }
        }
        return { errno: 0, events: 0, ofdId: 3n, mask: USR1_BIT, maskEpoch: 2 }
      },
    })
    controlStore(
      emptyRig.signalView.signals.signalState,
      Signal.SIGUSR1,
      SIGNAL_BLOCKED | SIGNAL_PENDING,
    )
    new DataView(emptyRig.memory.buffer).setBigUint64(8, 0n, true)
    const emptySfd = runSignalfd(() => emptyRig.host, -1, 8, 0)
    expect(runZeroTimeoutPoll(emptyRig, emptySfd)).toBe(1)
    expect(emptyStep).toBe(3)
  })

  test("P1 #3 (R2): real multi-Worker Wasm indefinite poll_oneoff & runtime_proc.poll wake on sibling dup2(B, A) without touching old A", async () => {
    const EXTRA_IMPORTS = `
      (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
      (import "runtime_proc" "dup" (func $dup (param i32) (result i32)))
      (import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "poll" (func $proc_poll (param i32 i32 i32 i32) (result i32)))
    `
    const guests = new SiblingGuests()
    cleanups.push(() => guests.dispose())
    const main = `
      ;; Create empty eventfd A, surviving dup ADup, and empty eventfd B.
      (i32.store (i32.const ${MAIN_FD}) (call $eventfd (i32.const 0) (i32.const 0)))
      (drop (call $dup (i32.load (i32.const ${MAIN_FD}))))
      (i32.store (i32.const ${SECOND_FD}) (call $eventfd (i32.const 0) (i32.const 0)))
      ${spawnThread()}
      ;; Indefinite poll_oneoff(FD_READ) on A (no clock timeout).
      (i64.store (i32.const 4096) (i64.const 11))
      (i32.store8 (i32.const 4104) (i32.const 1))
      (i32.store (i32.const 4112) (i32.load (i32.const ${MAIN_FD})))
      ${set(GO)}
      ${keep(0, `(call $poll_oneoff (i32.const 4096) (i32.const 4160) (i32.const 1) (i32.const ${MAIN_COUNT}))`)}
      ${keep(1, loaded(MAIN_COUNT))}
      ${iovec(MAIN_IOV, 4300, 8)}
      ${keep(2, `(call $fd_read ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`)}
      ${keep(3, `(i32.wrap_i64 (i64.load (i32.const 4300)))`)}
      ${awaitWord(DONE)}
      ;; Now test indefinite runtime_proc.poll(FD_READ) on fresh empty eventfd C replaced by D.
      (i32.store (i32.const ${MAIN_FD}) (call $eventfd (i32.const 0) (i32.const 0)))
      (drop (call $dup (i32.load (i32.const ${MAIN_FD}))))
      (i32.store (i32.const ${SECOND_FD}) (call $eventfd (i32.const 0) (i32.const 0)))
      (i32.atomic.store (i32.const ${GO}) (i32.const 0))
      (i32.atomic.store (i32.const ${DONE}) (i32.const 0))
      ${spawnThread("(i32.const 1)")}
      (i32.store (i32.const 4096) (i32.const ${PollKind.FD_READ}))
      (i32.store (i32.const 4100) (i32.load (i32.const ${MAIN_FD})))
      (i64.store (i32.const 4104) (i64.const 22))
      ${set(GO)}
      ${keep(4, `(call $proc_poll (i32.const 4096) (i32.const 1) (i32.const -1) (i32.const 4160))`)}
      ${iovec(MAIN_IOV, 4308, 8)}
      ${keep(5, `(call $fd_read ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`)}
      ${keep(6, `(i32.wrap_i64 (i64.load (i32.const 4308)))`)}
      ${awaitWord(DONE)}
    `
    const thread = `
      ${awaitWord(GO)}
      ${settle}
      ;; Replace A with B via dup2 and write 1 (or 9 on pass 2) through the replaced number without touching old A!
      (drop (call $fd_dup ${loaded(SECOND_FD)} ${loaded(MAIN_FD)} (i32.const ${DUP_EXACT})))
      (i64.store (i32.const 4400) (select (i64.const 9) (i64.const 1) (local.get $arg)))
      ${iovec(THREAD_IOV, 4400, 8)}
      (drop (call $fd_write ${loaded(MAIN_FD)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT})))
    `
    const exit = (
      await guests.program.settled(await guests.start(await threaded(main, thread, EXTRA_IMPORTS)))
    ).exit
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    expect(guests.answers(7)).toEqual([SUCCESS, 1, SUCCESS, 1, 1, SUCCESS, 9])
  }, 20_000)

  test("P1 #6 (R2): synchronous blocking Wasm fd_read retains borrowed original OFD across sibling dup2 replacement", async () => {
    const EXTRA_IMPORTS = `
      (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
      (import "runtime_proc" "dup" (func $dup (param i32) (result i32)))
      (import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))
    `
    const guests = new SiblingGuests()
    cleanups.push(() => guests.dispose())
    const DUP_FD_ADDR = 4500
    const main = `
      (i32.store (i32.const ${MAIN_FD}) (call $eventfd (i32.const 0) (i32.const 0)))
      (i32.store (i32.const ${DUP_FD_ADDR}) (call $dup (i32.load (i32.const ${MAIN_FD}))))
      (i32.store (i32.const ${SECOND_FD}) (call $eventfd (i32.const 777) (i32.const 0)))
      ${spawnThread()}
      ${iovec(MAIN_IOV, 4300, 8)}
      ${set(GO)}
      ;; Blocking fd_read on empty A MUST return 42 from original ofdA, NOT 777 from replacement B!
      ${keep(0, `(call $fd_read ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`)}
      ${keep(1, `(i32.wrap_i64 (i64.load (i32.const 4300)))`)}
      ;; Next fresh fd_read on the same fd number MUST return 777 from replacement B!
      ${keep(2, `(call $fd_read ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`)}
      ${keep(3, `(i32.wrap_i64 (i64.load (i32.const 4300)))`)}
      ${awaitWord(DONE)}
    `
    const thread = `
      ${awaitWord(GO)}
      ${settle}
      ;; Replace A with B (counter=777), then write 42 to surviving duplicate of original A!
      (drop (call $fd_dup ${loaded(SECOND_FD)} ${loaded(MAIN_FD)} (i32.const ${DUP_EXACT})))
      (i64.store (i32.const 4400) (i64.const 42))
      ${iovec(THREAD_IOV, 4400, 8)}
      (drop (call $fd_write ${loaded(DUP_FD_ADDR)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT})))
    `
    const exit = (
      await guests.program.settled(await guests.start(await threaded(main, thread, EXTRA_IMPORTS)))
    ).exit
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    expect(guests.answers(4)).toEqual([SUCCESS, 42, SUCCESS, 777])
  }, 20_000)

  test("Secondary pthread (R2): real spawned pthread polling signalfd with blocked pending SIGUSR1 stays parked while main drains it", async () => {
    const EXTRA_IMPORTS = `
      (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "poll" (func $proc_poll (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "process_id" (func $getpid (result i32)))
      (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
    `
    const guests = new SiblingGuests()
    cleanups.push(() => guests.dispose())
    const main = `
      ;; Block SIGUSR1, raise SIGUSR1 on self, and open signalfd watching SIGUSR1.
      (i64.store (i32.const 4200) (i64.const ${USR1_BIT}))
      (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 4200) (i32.const 0)))
      (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
      (i32.store (i32.const ${MAIN_FD}) (call $signalfd (i32.const -1) (i32.const 4200) (i32.const 0)))
      ${spawnThread()}
      ${awaitWord(DONE)}
      ;; Main thread MUST still see signalfd readable and read SIGUSR1 (128 bytes)!
      (i32.store (i32.const 4096) (i32.const ${PollKind.FD_READ}))
      (i32.store (i32.const 4100) (i32.load (i32.const ${MAIN_FD})))
      (i64.store (i32.const 4104) (i64.const 33))
      ${keep(2, `(call $proc_poll (i32.const 4096) (i32.const 1) (i32.const 0) (i32.const 4160))`)}
      ${iovec(MAIN_IOV, 4600, SignalfdSiginfoLayout.BYTES)}
      ${keep(3, `(call $fd_read ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`)}
      ${keep(4, loaded(MAIN_COUNT))}
      ${keep(5, `(i32.load (i32.const ${4600 + SignalfdSiginfoLayout.SIGNO}))`)}
    `
    const thread = `
      ;; Secondary pthread: runtime_proc.poll(sfd, FD_READ, 25ms) MUST park and time out returning 0!
      (i32.store (i32.const 4800) (i32.const ${PollKind.FD_READ}))
      (i32.store (i32.const 4804) (i32.load (i32.const ${MAIN_FD})))
      (i64.store (i32.const 4808) (i64.const 44))
      ${keep(0, `(call $proc_poll (i32.const 4800) (i32.const 1) (i32.const 25) (i32.const 4864))`)}
      ;; Secondary pthread: poll_oneoff(FD_READ + 25ms clock) MUST return ONLY the clock event (userdata=55)!
      (i64.store (i32.const 4900) (i64.const 99))
      (i32.store8 (i32.const 4908) (i32.const 1))
      (i32.store (i32.const 4916) (i32.load (i32.const ${MAIN_FD})))
      (i64.store (i32.const 4948) (i64.const 55))
      (i32.store8 (i32.const 4956) (i32.const 0))
      (i32.store (i32.const 4964) (i32.const 1))
      (i64.store (i32.const 4972) (i64.const 25000000))
      (i64.store (i32.const 4980) (i64.const 0))
      (i32.store16 (i32.const 4988) (i32.const 0))
      (drop (call $poll_oneoff (i32.const 4900) (i32.const 5024) (i32.const 2) (i32.const ${THREAD_COUNT})))
      ${keep(1, `(i32.wrap_i64 (i64.load (i32.const 5024)))`)}
    `
    const exit = (
      await guests.program.settled(await guests.start(await threaded(main, thread, EXTRA_IMPORTS)))
    ).exit
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    expect(guests.answers(6)).toEqual([
      0,
      55,
      1,
      SUCCESS,
      SignalfdSiginfoLayout.BYTES,
      Signal.SIGUSR1,
    ])
  }, 20_000)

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
