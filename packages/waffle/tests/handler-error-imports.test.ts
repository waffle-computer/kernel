import { expect, test } from "bun:test"
import type { WorkerForkController } from "../browser/worker/fork-controller.js"
import { createStandaloneProcImports } from "../browser/worker/standalone-proc-imports.js"
import { NO_WAIT_GENERATION, WaitCell, WAIT_REGISTRATION_WORDS } from "../core/control/park-lane.js"
import { EINTR, EIO, ENOMEM, EPIPE, SUCCESS } from "../core/control/errno.js"
import { DispatchFlags } from "../core/control/signal-restart.js"
import { DescriptorTable, OpenDescription, type Stream } from "../core/descriptors.js"
import { FilesystemError } from "../core/filesystem.js"
import { exitReason } from "../core/control/guest-exit.js"
import { Wasi, WasiExit } from "../core/index.js"
import { RIGHTS_ALL } from "../core/rights.js"
import { EVENTTYPE_FD_READ } from "../core/wasi/constants.js"
import { SubscriptionFdReadwrite, SubscriptionRecord } from "../core/wasi/poll-layout.js"
import { createSupervisedWaitImports } from "../interrupt/wait.js"
import { WasmSleepImport } from "../memory/wasm-format.js"
import { ProcessABI } from "../proc/abi.js"
import { runMaskedPoll } from "../proc/abi/ppoll.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { outcomeWord } from "../proc/outcome.js"
import {
  changeSignalMask,
  createSignalState,
  requestSignal,
  setSignalDisposition,
  SignalDisposition,
  SignalMaskHow,
  signalMask,
  signalPending,
  takeSignal,
  type SignalTransport,
  type SignalView,
} from "../proc/signals.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { HandlerWait } from "./fixtures/handler-error-run.js"
import { importedFdRead } from "./fixtures/fd-read-import.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { makeBaseService } from "./fixtures/process-service-stub.js"
import { stubSignalBackend } from "./fixtures/signal-backend-stub.js"
import { TestVfs } from "./vfs-test-fs.js"

// A JavaScript error that an import throws inside a signal handler. Guests cannot make the runtime's
// own imports throw one on demand, so these tests give a real Wasm handler a host import that does,
// and run it from the real waits. tests/handler-errors.test.ts covers what guests can do by themselves.

const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
const CAUGHT = -1
const SPAWNED = 55
const EXIT_CODE = 7
/** What Firefox throws for every failed allocation: equal strings cannot be told apart. */
const FIREFOX_OUT_OF_MEMORY = "out of memory"
const Mem = {
  IOV: 64,
  COUNT: 96,
  SUBS: 128,
  EVENTS: 256,
  SET: 512,
  WORD: 520,
  REQUEST: 1024,
} as const

/** Calls `host.wait`, whose handler calls `host.fail`, with and without a `catch_all` around it. */
const guest = await compileWat(
  "handler-host-error.wat",
  `(module
    (import "host" "wait" (func $wait (result i32)))
    (import "host" "claim" (func $claim))
    (import "host" "fail" (func $fail))
    (func (export "dispatch") (result i32)
      (call $claim)
      (call $fail)
      (i32.const ${DispatchFlags.RAN}))
    (func (export "run") (result i32) (call $wait))
    (func (export "guarded") (result i32)
      (try (result i32) (do (call $wait)) (catch_all (i32.const ${CAUGHT})))))`,
)

interface Guest {
  readonly dispatch: () => number
  readonly run: () => number
  readonly guarded: () => number
}

interface Rig {
  readonly guest: Guest
  readonly transport: SignalTransport
  readonly dispatcher: SignalDispatcher
  readonly registration: Int32Array
  /** How many memory waits are registered with the stop protocol. */
  registered: number
  /** How often the handler ran. */
  handled: number
  /** Set to make the handler's import throw `error`. */
  failure: { readonly error: unknown } | undefined
  /** Set to do something else in the handler's import. */
  inHandler: (() => void) | undefined
  /** Set to make the pipe answer with these bytes instead of `EINTR`. */
  received: Uint8Array | undefined
  /** Set to make the pipe's reads and readiness checks throw `error`. */
  broken: { readonly error: unknown } | undefined
  /** Set to make the owner refuse a spawn by throwing `error`. */
  refusal: { readonly error: unknown } | undefined
  readonly data: DataView
  readonly enter: Readonly<Record<Entry, () => number>>
}

function makeTransport(): SignalTransport {
  const cell = () => new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const transport = {
    signalState: createSignalState(),
    interrupt: cell(),
    requestedSignal: cell(),
    outcome: outcomeWord(),
    park: cell(),
  }
  setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  return transport
}

/** The sleep-capable read of a Worker whose program cannot sleep. */
function plainSleepRead(wasi: Wasi, dispatcher: SignalDispatcher) {
  const forkController = {
    assertNotLanding() {},
    buildForkImports: () => ({}),
  } as unknown as WorkerForkController
  const { imports } = createStandaloneProcImports({
    forkController,
    wasi: () => wasi,
    inherited: () => [],
    dispatcher,
    fatal: () => 0,
    defaultSignal() {},
    checkActive() {},
    checkFatal() {},
    parkIfStopped() {},
  })
  return imports[WasmSleepImport.READ] as (...args: number[]) => number
}

/** Spawning is here beside the waits because it has its own error handling around a handler. */
const SPAWN = "spawn"
type Entry = HandlerWait | typeof SPAWN

function makeRig(entry: Entry): Rig {
  const transport = makeTransport()
  const view: SignalView = {
    physicalOutcome: transport.outcome,
    physicalInterrupt: transport.interrupt,
    signals: transport,
    spawnDiagnostic: "",
  }
  const dispatcher = new SignalDispatcher({ signalView: () => view, checkFatal: () => {} })
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: new TestVfs(),
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
    interruptPending: () => signalPending(transport),
    signalDispatcher: dispatcher,
  })
  wasi.bindMemory(memory)
  const pipe: Stream = {
    kind: "pipe",
    read: (chunks) => {
      if (rig.broken) throw rig.broken.error
      if (!rig.received) return -EINTR
      chunks[0]!.set(rig.received)
      return rig.received.length
    },
    write: () => 0,
    readiness: () => {
      if (rig.broken) throw rig.broken.error
      return { readable: false, writable: false, hangup: false }
    },
    close() {},
  }
  const fd = wasi.descriptors.add(new OpenDescription(pipe), {
    rightsBase: RIGHTS_ALL,
    rightsInheriting: 0n,
  })
  const data = new DataView(memory.buffer)
  data.setUint32(Mem.IOV, Mem.IOV + 8, true)
  data.setUint32(Mem.IOV + 4, 1, true)
  data.setUint8(Mem.SUBS + SubscriptionRecord.Type, EVENTTYPE_FD_READ)
  data.setUint32(Mem.SUBS + SubscriptionFdReadwrite.Fd, fd, true)
  const registration = new Int32Array(
    new SharedArrayBuffer(WAIT_REGISTRATION_WORDS * Int32Array.BYTES_PER_ELEMENT),
  )
  const setMask = (mask: bigint) =>
    changeSignalMask(transport.signalState, SignalMaskHow.SETMASK, mask, transport.interrupt)
      .previous
  const backend = stubSignalBackend({
    dispatcher,
    swapTemporaryMask: (mask) => ({ result: 0, previous: setMask(mask) }),
    restoreTemporaryMask: (mask) => {
      setMask(mask)
      return 0
    },
  })
  const waits = createSupervisedWaitImports(memory, registration, () => 0, {
    signals: { park: transport.park!, dispatcher },
    registered: () => {
      rig.registered++
      return true
    },
    cleared: () => rig.registered--,
    resumed: () => false,
  })
  const fdRead = importedFdRead(wasi)
  const sleepRead = plainSleepRead(wasi, dispatcher)
  const request = new TextEncoder().encode(
    JSON.stringify({ executable: "/bin/x", argv: ["x"], env: {}, cwd: "/", job: 0, fds: [] }),
  )
  new Uint8Array(memory.buffer).set(request, Mem.REQUEST)
  const abi = new ProcessABI({
    pid: 1,
    processIdentity: { pid: 1, parentPid: 0 },
    memory: () => memory,
    descriptors: new DescriptorTable(),
    fs: new TestVfs(),
    service: makeBaseService({
      requestSpawn: () => {
        if (rig.refusal) throw rig.refusal.error
        return { poll: () => SPAWNED, cancel: () => false }
      },
    }),
    wake: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    signals: transport,
    signalView: view,
    signalDispatcher: dispatcher,
  })
  const enter: Readonly<Record<Entry, () => number>> = {
    [HandlerWait.MASKED]: () =>
      runMaskedPoll(wasi.state, backend, Mem.SUBS, Mem.EVENTS, 1, Mem.COUNT, Mem.SET),
    [HandlerWait.IMPORT]: () => fdRead(fd, Mem.IOV, 1, Mem.COUNT),
    [HandlerWait.UNSLEEPING]: () => sleepRead(fd, Mem.IOV, 1, Mem.COUNT),
    [HandlerWait.MEMORY]: () => waits.__waffle_wait32(Mem.WORD, 0, -1n, 0),
    [SPAWN]: () => abi.imports.spawn!(Mem.REQUEST, request.length),
  }
  const instance = new WebAssembly.Instance(new WebAssembly.Module(guest), {
    host: {
      wait: enter[entry],
      claim: () => {
        dispatcher.exitCritical()
        takeSignal(transport.signalState, transport.interrupt)
        rig.handled++
      },
      fail: () => {
        rig.inHandler?.()
        if (rig.failure) throw rig.failure.error
      },
    },
  })
  const rig: Rig = {
    guest: instance.exports as unknown as Guest,
    transport,
    dispatcher,
    registration,
    registered: 0,
    handled: 0,
    failure: undefined,
    inHandler: undefined,
    received: undefined,
    broken: undefined,
    refusal: undefined,
    data,
    enter,
  }
  dispatcher.bind(rig.guest.dispatch)
  return rig
}

/** Blocks SIGUSR1 for a masked wait, which lets it in, and leaves it pending for the next wait. */
function pend(rig: Rig, entry: Entry): void {
  if (entry === HandlerWait.MASKED)
    changeSignalMask(
      rig.transport.signalState,
      SignalMaskHow.BLOCK,
      USR1_BIT,
      rig.transport.interrupt,
    )
  requestSignal(rig.transport, Signal.SIGUSR1, true)
}

function thrownBy(action: () => unknown): { readonly error: unknown } | undefined {
  try {
    action()
  } catch (error) {
    return { error }
  }
  return undefined
}

/** Each would be an errno if the import itself had failed with it. */
const errors = [
  ["an ordinary error", new Error("host import failed")],
  ["a RangeError", new RangeError("host import failed")],
  ["a filesystem error", new FilesystemError(EPIPE)],
  ["a process error", new ProcessError(ProcessErrno.PERM, "refused")],
  ["Firefox's out-of-memory string", FIREFOX_OUT_OF_MEMORY],
] as const

const entries = (Object.values(HandlerWait) as Entry[]).concat(SPAWN)

for (const entry of entries) {
  for (const [name, error] of errors) {
    test(`${name} thrown in a handler leaves ${entry} unchanged`, () => {
      const rig = makeRig(entry)
      rig.failure = { error }
      pend(rig, entry)
      expect(thrownBy(rig.guest.run)).toEqual({ error })
      expect(rig.handled).toBe(1)
    })
  }

  test(`a program that catches a handler's error from ${entry} can go on`, () => {
    const rig = makeRig(entry)
    rig.failure = { error: new RangeError("host import failed") }
    pend(rig, entry)
    expect(rig.guest.guarded()).toBe(CAUGHT)
    // As for a jump, a masked wait keeps its temporary mask: the restore was skipped.
    expect(signalMask(rig.transport.signalState) & USR1_BIT).toBe(0n)
    expect(rig.registration[WaitCell.Generation]).toBe(NO_WAIT_GENERATION)
    expect(rig.registered).toBe(0)
    expect(rig.dispatcher.isInCriticalSection).toBe(false)

    rig.failure = undefined
    pend(rig, entry)
    expect(rig.guest.guarded()).not.toBe(CAUGHT)
    expect(rig.handled).toBe(2)
  })
}

for (const entry of entries) {
  test(`a string a program caught from ${entry} does not hide a later failed allocation`, () => {
    const rig = makeRig(entry)
    rig.failure = { error: FIREFOX_OUT_OF_MEMORY }
    pend(rig, entry)
    expect(rig.guest.guarded()).toBe(CAUGHT)

    rig.refusal = { error: FIREFOX_OUT_OF_MEMORY }
    expect(rig.enter[SPAWN]()).toBe(-ENOMEM)
  })
}

for (const [entry, answer] of [
  // A WASI import answers `EIO` for a value that is not an error object.
  [HandlerWait.IMPORT, EIO],
  [HandlerWait.UNSLEEPING, -ENOMEM],
  [HandlerWait.MASKED, -ENOMEM],
] as const) {
  test(`a string a program caught does not hide a later failure inside ${entry}`, () => {
    const rig = makeRig(SPAWN)
    rig.failure = { error: FIREFOX_OUT_OF_MEMORY }
    pend(rig, SPAWN)
    expect(rig.guest.guarded()).toBe(CAUGHT)

    rig.broken = { error: FIREFOX_OUT_OF_MEMORY }
    expect(rig.enter[entry]()).toBe(answer)
  })
}

/** In the first handler, reads the pipe, whose own handler throws `error`. */
function failNestedRead(rig: Rig, error: unknown): { readonly error: unknown } | undefined {
  rig.inHandler = undefined
  rig.failure = { error }
  pend(rig, HandlerWait.IMPORT)
  const thrown = thrownBy(rig.enter[HandlerWait.IMPORT])
  rig.failure = undefined
  return thrown
}

for (const [name, error] of errors) {
  test(`${name} from a nested handler leaves both imports unchanged`, () => {
    const rig = makeRig(SPAWN)
    rig.inHandler = () => {
      const thrown = failNestedRead(rig, error)
      // Another import starts before the handler lets the error go on.
      expect(rig.enter[SPAWN]()).toBe(SPAWNED)
      if (thrown) throw thrown.error
    }
    pend(rig, SPAWN)
    expect(thrownBy(rig.guest.run)).toEqual({ error })
    expect(rig.handled).toBe(2)
  })
}

for (const entry of entries) {
  test(`an exit from a nested handler leaves ${entry} after the outer handler cleaned up`, () => {
    const rig = makeRig(entry)
    const exit = new WasiExit(EXIT_CODE)
    rig.inHandler = () => {
      const thrown = failNestedRead(rig, exit)
      expect(thrown?.error).toBeInstanceOf(WebAssembly.RuntimeError)
      // Another import starts, and forgets the recorded error, before the handler lets it go on.
      expect(rig.enter[SPAWN]()).toBe(SPAWNED)
      throw thrown!.error
    }
    pend(rig, entry)
    expect(exitReason(thrownBy(rig.guest.run)?.error)).toBe(exit)
    expect(rig.handled).toBe(2)
  })
}

test("an outer handler that keeps a nested exit to itself cannot keep the program running", () => {
  const rig = makeRig(SPAWN)
  const exit = new WasiExit(EXIT_CODE)
  rig.inHandler = () => {
    expect(failNestedRead(rig, exit)).toBeDefined()
  }
  pend(rig, SPAWN)
  expect(rig.guest.run()).toBe(SPAWNED)
  const later = thrownBy(rig.enter[HandlerWait.IMPORT])
  expect(exitReason(later?.error)).toBe(exit)
})

test("a string a handler caught does not hide a failed allocation in the import that ran it", () => {
  const rig = makeRig(SPAWN)
  rig.refusal = { error: FIREFOX_OUT_OF_MEMORY }
  rig.inHandler = () => {
    expect(failNestedRead(rig, FIREFOX_OUT_OF_MEMORY)).toEqual({ error: FIREFOX_OUT_OF_MEMORY })
  }
  pend(rig, SPAWN)
  expect(rig.guest.run()).toBe(-ENOMEM)
  expect(rig.handled).toBe(2)
})

test("bytes already read stay in the guest's memory when the handler after them throws", () => {
  const rig = makeRig(HandlerWait.IMPORT)
  const error = new Error("host import failed")
  rig.received = Uint8Array.of(0x5a)
  rig.failure = { error }
  pend(rig, HandlerWait.IMPORT)
  expect(thrownBy(rig.guest.run)).toEqual({ error })
  expect(rig.handled).toBe(1)
  expect(rig.data.getUint8(Mem.IOV + 8)).toBe(0x5a)
  expect(rig.data.getUint32(Mem.COUNT, true)).toBe(1)

  // The read is not repeated: the next one returns the pipe's next answer.
  rig.failure = undefined
  rig.received = Uint8Array.of(0x5b)
  expect(rig.guest.run()).toBe(SUCCESS)
  expect(rig.data.getUint8(Mem.IOV + 8)).toBe(0x5b)
})
