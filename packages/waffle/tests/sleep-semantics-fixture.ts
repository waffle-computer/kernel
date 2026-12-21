import { expect } from "bun:test"
import { DispatchFlags } from "../core/control/signal-restart.js"
import {
  SLEEP_CONTROL_BYTES,
  SLEEP_YIELD_RC,
  SleepControl,
  type SleepHooks,
  type SleepWait,
} from "../core/control/sleep.js"
import { RIGHTS_ALL } from "../core/rights.js"
import { Wasi } from "../core/wasi.js"
import { EVENTTYPE_FD_READ } from "../core/wasi/constants.js"
import { Iovec } from "../core/wasi/layout.js"
import {
  EventRecord,
  SubscriptionFdReadwrite,
  SubscriptionRecord,
} from "../core/wasi/poll-layout.js"
import { WasmSleepImport } from "../memory/wasm-format.js"
import { ProcessABI } from "../proc/abi.js"
import { createSleepImports } from "../proc/abi/sleep.js"
import { type ControlCells, controlLoad, controlStore } from "../proc/control.js"
import { directoryState } from "../proc/directory.js"
import { decodeOwnerRequestFrame } from "../proc/owner/request-codec.js"
import type { OwnerImage } from "../proc/owner/spawn.js"
import { spawnError } from "../proc/start-failure.js"
import { createTtyParkContext } from "../proc/owner/stop.js"
import {
  buildOwnerTtyCaller,
  isTtyCallerSignalIgnoredOrBlocked,
  serveGuestTtyRequest,
  type DecodedTtyOwnerRequest,
} from "../proc/owner/tty/guest.js"
import { createWorkerProcessTransport } from "../proc/owner/worker-transport.js"
import {
  armSignalHint,
  changeSignalMask,
  encodeJobStop,
  isJobStopped,
  publishSignal,
  setSignalDisposition,
  SignalAction,
  SignalClaim,
  signalDisposition,
  SignalDisposition,
  signalMask,
  signalPending,
  takeSignal,
  wakeParkWord,
} from "../proc/signals.js"
import { HOST_TTY_CALLER, HOST_TTY_IMAGE_KEY, type TtyCaller } from "../proc/tty/caller.js"
import { runOwnerTtyLaneBlocking, type OwnerTtyLaneContext } from "../proc/tty/client.js"
import { TtyController } from "../proc/tty/controller.js"
import { createOwnerTtyTransport, type TtyEndpoint } from "../proc/tty/endpoint.js"
import {
  allocateTtyTable,
  createDefaultTermios,
  encodeTermios,
  TermiosCC,
  TermiosLFlag,
  TERMIOS_BYTES,
  TtyIoctl,
  TtyOpenFlag,
  TtyTableView,
} from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"
import { makeBaseService } from "./fixtures/process-service-stub.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"
import { dispatcherOf, viewOf } from "./fixtures/signal-return-host.js"

const NS_PER_MS = 1_000_000n
const Membership = { PGID: 0, SID: 1 } as const
const STOP_TOKEN = 1
const PRESSURE_TOKEN = 7
const IDLE_MS = 2000
/** More client turns than any script here needs. A loop that stops making progress fails on it. */
const MAX_TURNS = 200
const EMPTY = new Uint8Array()
const SHELL_PID = 100
const PEER_PID = 50
/** Image keys of shells count up from one. */
const PEER_KEY = 1_000_000
export const READ_BYTES = 4
export const Mem = {
  SUBS: 16,
  EVENTS: 256,
  COUNT: 512,
  MASK: 520,
  IOV: 544,
  BYTES: 640,
} as const
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const four = ["i32", "i32", "i32", "i32"] as const
const guest = guestModule("runtime_proc", [
  { name: WasmSleepImport.READ, parameters: four },
  { name: WasmSleepImport.PPOLL, parameters: [...four, "i32"] },
])

type Step = () => void
interface Timer {
  readonly due: bigint
  readonly fire: Step
}

/** One PTY under the real controller, with a clock and a list of outside events the test owns.
 * An event runs only once every reader waits, so a script means the same awake and asleep. */
export class SleepTerminal {
  readonly table = allocateTtyTable()
  readonly tty: TtyController
  readonly master
  readonly shells: SleepShell[] = []
  readonly log: unknown[] = []
  readonly steps: Step[] = []
  orphaned = false
  now = 0n
  nextKey = 1
  nextSleep = 1
  private peer?: TtyCaller
  private readonly timers = new Set<Timer>()

  constructor(readonly sleeps: boolean) {
    this.tty = new TtyController(this.table, {
      nowNs: () => this.now,
      setTimeout: (fire, ms) => {
        const timer = { due: this.now + BigInt(ms) * NS_PER_MS, fire }
        this.timers.add(timer)
        return timer as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (timer) => {
        this.timers.delete(timer as unknown as Timer)
      },
      hasLiveGroupInSession: () => true,
      isOrphanedProcessGroup: () => this.orphaned,
      isSigttinIgnoredOrBlocked: (caller) => this.suppressed(caller, Signal.SIGTTIN),
      isSigttouIgnoredOrBlocked: () => true,
      isCallerStopped: (caller) => this.shell(caller)?.stopped === true,
      isCallerInterrupted: (caller) => this.shell(caller)?.interrupted === true,
      resolveCaller: (key) => this.shells.find((shell) => shell.image.key === key)?.caller(),
      signalSessionLeader: (sid, signal) => {
        this.shells.find((shell) => shell.pid === sid)?.deliver(signal)
      },
      signalGroup: (_sid, pgid, signal, caller) => {
        if (signal === Signal.SIGTTIN) this.log.push("SIGTTIN")
        for (const shell of this.shells) if (shell.pgid === pgid) shell.deliver(signal)
        const own = caller && this.shell(caller)
        return {
          callerHandled: own?.handles(signal) === true,
          callerStopped: own?.stopped === true,
        }
      },
    })
    this.master = this.tty.openPtmx(HOST_TTY_CALLER, TtyOpenFlag.NOCTTY)
    this.tty.ioctl(HOST_TTY_CALLER, this.master.endpointId, TtyIoctl.TIOCSPTLCK, 0, EMPTY)
  }

  private shell(caller: TtyCaller) {
    return this.shells.find((shell) => shell.pid === caller.pid)
  }

  private suppressed(caller: TtyCaller, signal: number) {
    return isTtyCallerSignalIgnoredOrBlocked(caller, signal, () => this.shell(caller)?.row)
  }

  /** Another process of the first shell's session, awake and never stopped. */
  private peerIoctl(request: number, argument = 0, body: Uint8Array = EMPTY) {
    const { slot, generation } = this.master
    if (!this.peer) {
      const { identity } = this.shells[0]!
      this.peer = {
        ...identity,
        imageKey: PEER_KEY,
        holder: PEER_KEY,
        pid: PEER_PID,
        logicalPid: PEER_PID,
        pgid: PEER_PID,
      }
      this.tty.onSpawnProcess(identity.pid, PEER_PID, false)
      this.tty.openSlaveBySlot(this.peer, slot, generation, 0)
    }
    this.tty.ioctl(this.peer, this.shells[0]!.endpointId, request, argument, body)
  }

  /** Raw mode with these VMIN and VTIME, set by the peer. */
  raw(min: number, time: number) {
    const settings = createDefaultTermios()
    settings.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    settings.cc[TermiosCC.VMIN] = min
    settings.cc[TermiosCC.VTIME] = time
    const body = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(settings, body)
    this.peerIoctl(TtyIoctl.TCSETS, 0, body)
  }

  type(input: string) {
    this.tty.write(HOST_TTY_CALLER, this.master.endpointId, encoder.encode(input), false)
  }

  output(max: number) {
    return this.tty.read(HOST_TTY_CALLER, this.master.endpointId, max, true)
  }

  hangup() {
    this.tty.closeHold(HOST_TTY_IMAGE_KEY, this.master.endpointId)
  }

  foreground(pgid: number) {
    this.peerIoctl(TtyIoctl.TIOCSPGRP, pgid)
  }

  advance(ms: number) {
    this.now += BigInt(ms) * NS_PER_MS
    for (const timer of this.timers) {
      if (timer.due > this.now) continue
      this.timers.delete(timer)
      timer.fire()
    }
  }

  get queued() {
    return new TtyTableView(this.table).readSlot(this.master.slot).slave.nbytes
  }

  /** Every reader waits. Let the next outside event happen. */
  step() {
    const next = this.steps.shift()
    if (!next) throw new Error("a waiter was never woken")
    next()
    this.tty.pruneCancelledWaiters()
    for (const shell of this.shells) wakeParkWord(shell.park)
  }
}

/** The program side of a shell: the real imports, dispatcher, lane client and owner dispatch.
 * Only libc's retry loop and the Worker replacement between two sleeps are played by hand. */
export class SleepShell implements SleepHooks {
  readonly idleSleepTimeoutMs = IDLE_MS
  readonly control = new SleepControl(new SharedArrayBuffer(SLEEP_CONTROL_BYTES))
  readonly park = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  readonly memory = new WebAssembly.Memory({ initial: 4 })
  readonly view = new DataView(this.memory.buffer)
  readonly row
  readonly endpointId: number
  readonly terminal: TtyEndpoint
  readonly fd: number
  readonly wasi: Wasi
  image: OwnerImage
  sleepCount = 0
  refusals = 0
  /** Whether memory pressure ends an armed wait. Without it the wait runs to its own deadline. */
  pressure = true
  /** Runs once, while the first wait that may sleep is still parked. */
  onArmed: Step = () => {}
  /** Runs after the call gave up its wait and before the owner hears about it. */
  onYield: Step = () => {}
  /** Runs between a wake and its grant, while the next Worker would be starting. */
  onWaking: Step = () => {}
  onHandler: (signal: number) => number = () => DispatchFlags.RAN
  /** Runs at each signal check, between sampling the park word and parking on it. */
  onCheck: Step = () => {}
  private readonly exports: WebAssembly.Instance
  private pending?: SleepWait
  private grant?: { readonly refused: boolean; readonly sleepId?: number }
  private woken = false
  private turns = 0

  constructor(
    readonly pty: SleepTerminal,
    readonly pid = SHELL_PID,
    session = pid,
  ) {
    const env = makeS2a2OwnerEnv({ transport: createWorkerProcessTransport({ capacity: 2, pid }) })
    this.row = directoryState(env.image.handle)
    controlStore(this.row.membership, Membership.PGID, pid)
    controlStore(this.row.membership, Membership.SID, session)
    setSignalDisposition(this.signals.signalState, Signal.SIGHUP, SignalDisposition.IGNORE)
    const key = pty.nextKey++
    const root = { ...env.image.root, ttys: pty.tty }
    this.image = { ...env.image, key, holder: key, root, park: this.park }
    pty.shells.push(this)
    if (session !== pid) pty.tty.onSpawnProcess(session, pid, false)
    const { slot, generation } = pty.master
    const slave = pty.tty.openSlaveBySlot(this.identity, slot, generation, 0)
    this.endpointId = slave.endpointId

    const context: OwnerTtyLaneContext = {
      owner: {
        ...env.area,
        doorbell: env.doorbell,
        fault: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        attachments: { postMessage() {} },
      },
      lane: env.guestLane,
      admission: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)).fill(1),
      generation: 1,
      signals: this.signals,
      signalClaim: SignalClaim.MAIN,
      wake: this.park,
      checkAlive: () => this.onCheck(),
      parkIfStopped: () => this.parkIfStopped(),
      wait: (word, expected, ms) => this.wait(word, expected, ms),
    }
    const transport = createOwnerTtyTransport(
      new TtyTableView(pty.table),
      (body, interruptible, sleep) => runOwnerTtyLaneBlocking(context, body, interruptible, sleep),
      undefined,
      undefined,
      () => true,
    )
    this.terminal = transport.wrapEndpoint(slave, 0)

    const dispatcher = dispatcherOf(viewOf(this.signals))
    dispatcher.bind(() => {
      const signal = takeSignal(this.signals.signalState, this.signals.interrupt)
      dispatcher.exitCritical()
      pty.log.push(`handler ${signal} count ${this.count} mask ${this.mask}`)
      return this.onHandler(signal)
    })
    this.dispatcher = dispatcher
    const namespaces: WebAssembly.Imports = {}
    const fs = {} as never
    this.wasi = new Wasi({
      fs,
      namespaces,
      args: [],
      env: {},
      preopens: {},
      stdout() {},
      stderr() {},
      sleep() {
        throw new Error("no legacy sleep")
      },
      guardImport() {},
      signalDispatcher: dispatcher,
      interruptPending: () => {
        this.onCheck()
        return this.interrupted
      },
      parkIfJobStopped: () => this.parkIfStopped(),
      park: this.park,
      wait: (word, expected, ms) => this.wait(word, expected, ms),
    })
    const abi = new ProcessABI({
      processIdentity: { pid, parentPid: 1 },
      pid,
      memory: this.memory,
      descriptors: this.wasi.descriptors,
      fs,
      wasi: this.wasi,
      sleep: this,
      sleepImports: createSleepImports,
      nowNs: () => pty.now,
      signals: this.signals,
      signalDispatcher: dispatcher,
      park: this.park,
      parkIfStopped: () => this.parkIfStopped(),
      service: makeBaseService({
        signalMask: (_pid, how, set) =>
          changeSignalMask(this.signals.signalState, how, set!, this.signals.interrupt).previous,
      }),
    })
    namespaces.runtime_proc = abi.imports
    const imports = this.wasi.imports(guest, { env: { memory: this.memory } })
    this.exports = new WebAssembly.Instance(guest, imports)
    this.fd = this.wasi.descriptors.open(this.terminal, RIGHTS_ALL, RIGHTS_ALL)
    this.view.setUint32(Mem.IOV, Mem.BYTES, true)
    this.watch([EVENTTYPE_FD_READ])
  }

  private readonly dispatcher

  get signals() {
    return this.row.signals
  }
  get stopped() {
    return isJobStopped(this.signals)
  }
  get interrupted() {
    return signalPending(this.signals)
  }
  get mask() {
    return signalMask(this.signals.signalState)
  }
  get pgid() {
    return this.identity.pgid
  }
  get count() {
    return this.view.getUint32(Mem.COUNT, true)
  }

  get eventType() {
    return this.view.getUint8(Mem.EVENTS + EventRecord.Type)
  }

  /** Move this process into another group of its session. */
  join(pgid: number) {
    controlStore(this.row.membership, Membership.PGID, pgid)
  }

  /** The process as the terminal knows it, whether or not an image runs it now. */
  get identity(): TtyCaller {
    return buildOwnerTtyCaller(this.image, true)
  }

  caller(): TtyCaller | undefined {
    if (!this.image.retired) return this.identity
  }

  handles(signal: number) {
    return signalDisposition(this.signals.signalState, signal) === SignalDisposition.HANDLE
  }

  on(signal: number, disposition: number = SignalDisposition.HANDLE) {
    setSignalDisposition(this.signals.signalState, signal, disposition)
  }

  /** The effect of the owner's delivery on this one process. */
  deliver(signal: number) {
    const { signalState, interrupt, jobStop } = this.signals
    if (signal === Signal.SIGCONT) controlStore(jobStop, 0, 0)
    const action = publishSignal(signalState, signal)
    if (action === SignalAction.STOP) controlStore(jobStop, 0, encodeJobStop(signal, STOP_TOKEN))
    const caught = action === SignalAction.HANDLED
    if (caught) armSignalHint(interrupt, signal)
    if (signal === Signal.SIGCONT)
      this.pty.tty.onProcessContinued(this.pid, new Set(caught ? [this.image.key] : []))
    wakeParkWord(this.park)
  }

  eligible() {
    return this.pty.sleeps
  }
  advertise() {}
  yield(wait: SleepWait) {
    this.pending = wait
    this.dispatcher.enterCritical()
    this.onYield()
  }
  retry() {
    const { grant, pending: wait } = this
    if (!grant || !wait) return
    this.grant = undefined
    this.pending = undefined
    this.dispatcher.exitCritical()
    return { wait, ...grant }
  }

  private parkIfStopped() {
    while (this.stopped) this.pty.step()
  }

  /** The owner serves whatever the lane holds, then memory pressure, then the outside world. */
  private wait(word: ControlCells | undefined, expected: number, ms: number) {
    if (++this.turns > MAX_TURNS) throw new Error("the wait made no progress")
    if (word && controlLoad(word) !== expected) return
    if (this.serve()) return
    if (ms === Infinity) return this.pty.step()
    const { onArmed } = this
    this.onArmed = () => {}
    onArmed()
    if (!this.pressure) return this.pty.advance(ms)
    this.press()
  }

  /** The page asks this wait to sleep. */
  press() {
    expect(this.control.request(PRESSURE_TOKEN)).toBe(true)
    wakeParkWord(this.park)
  }

  private serve(): boolean {
    const { image } = this
    const claim = image.lane.claim()
    if (!claim) return false
    if ("errno" in claim) throw new Error("malformed request")
    let result: number
    let payload = EMPTY
    try {
      const frame = decodeOwnerRequestFrame(claim.body, claim.length) as DecodedTtyOwnerRequest
      const op = serveGuestTtyRequest(image, frame, true, () =>
        createTtyParkContext(
          image,
          image.lane,
          claim.id,
          () => !image.retired,
          () => false,
        ),
      )
      if (op.parked) return true
      result = op.result
      payload = (op.replyPayload ?? EMPTY) as typeof EMPTY
    } catch (error) {
      result = -spawnError(error).errno
    }
    image.lane.complete(claim.id, result, payload)
    wakeParkWord(this.park)
    return true
  }

  /** What the owner decides about a reservation. False leaves the call to its refused retry. */
  commit(): number | undefined {
    const { image, pending } = this
    const { tty } = this.pty
    if (!pending) throw new Error("nothing yielded")
    if (this.interrupted || !tty.canSleep(image.holder, pending, image.handle)) {
      this.refusals++
      this.grant = { refused: true }
      return
    }
    const sleepId = this.pty.nextSleep++
    this.sleepCount++
    this.woken = false
    tty.armSleep(sleepId, image.handle, image.holder, pending, () => {
      this.woken = true
    })
    image.retired = true
    tty.cancelImageWaiters(image.key)
    return sleepId
  }

  get wakes() {
    return !this.stopped && (this.woken || this.interrupted)
  }

  /** Move the epoch to its next image and let that one retry the call. */
  wake(sleepId: number) {
    const { tty } = this.pty
    tty.wakeSleep(sleepId)
    this.onWaking()
    const key = this.pty.nextKey++
    tty.adoptSleep(sleepId, this.image.holder, key)
    this.image = { ...this.image, key, holder: key, retired: false }
    this.grant = { refused: false, sleepId }
  }

  private sleepOnce() {
    const sleepId = this.commit()
    if (sleepId === undefined) return
    while (!this.wakes) this.pty.step()
    this.wake(sleepId)
  }

  private call(run: () => number): number {
    for (;;) {
      const rc = run()
      if (rc !== SLEEP_YIELD_RC) return rc
      this.sleepOnce()
    }
  }

  tryRead(max = READ_BYTES) {
    this.view.setUint32(Mem.COUNT, 0, true)
    this.view.setUint32(Mem.IOV + Iovec.BufLen, max, true)
    return guestFunction(this.exports, WasmSleepImport.READ)(this.fd, Mem.IOV, 1, Mem.COUNT)
  }

  tryPoll(mask = 0) {
    this.view.setUint32(Mem.COUNT, 0, true)
    const poll = guestFunction(this.exports, WasmSleepImport.PPOLL)
    return poll(Mem.SUBS, Mem.EVENTS, this.interests, Mem.COUNT, mask)
  }

  private interests = 0
  watch(types: readonly number[]) {
    this.interests = types.length
    for (const [index, type] of types.entries()) {
      const at = Mem.SUBS + index * SubscriptionRecord.Bytes
      this.view.setUint8(at + SubscriptionRecord.Type, type)
      this.view.setUint32(at + SubscriptionFdReadwrite.Fd, this.fd, true)
    }
  }

  get text() {
    return decoder.decode(new Uint8Array(this.memory.buffer, Mem.BYTES, this.count).slice())
  }

  /** libc's `read`: whatever happened in between, one result. */
  read(max = READ_BYTES) {
    const rc = this.call(() => this.tryRead(max))
    this.pty.log.push(rc === 0 ? `read ${JSON.stringify(this.text)}` : `read ${rc}`)
    return rc
  }

  poll(mask?: bigint) {
    if (mask !== undefined) this.view.setBigUint64(Mem.MASK, mask, true)
    const rc = this.call(() => this.tryPoll(mask === undefined ? 0 : Mem.MASK))
    this.pty.log.push(`poll ${rc} count ${this.count} mask ${this.mask}`)
    return rc
  }
}

type Script = (pty: SleepTerminal, shell: SleepShell) => void
const Reader = { PARKED: "parked", ASLEEP: "asleep", WAKING: "waking" } as const
type Reader = (typeof Reader)[keyof typeof Reader]

function play(reader: Reader, script: Script) {
  const pty = new SleepTerminal(reader !== Reader.PARKED)
  const shell = new SleepShell(pty)
  if (reader === Reader.WAKING)
    shell.onWaking = () => {
      if (pty.steps.length > 0) pty.step()
    }
  script(pty, shell)
  expect(pty.steps).toEqual([])
  pty.log.push(`queued ${pty.queued}`)
  return { log: pty.log, sleeps: shell.sleepCount }
}

/** Run one script three times: the reader stays parked, sleeps whenever it may, or sleeps and has
 * the next outside event arrive between its wake and its grant. The program sees no difference. */
export function compare(script: Script) {
  const parked = play(Reader.PARKED, script)
  expect(parked.sleeps).toBe(0)
  const [asleep, waking] = [Reader.ASLEEP, Reader.WAKING].map((reader) => play(reader, script))
  expect(asleep!.log).toEqual(parked.log)
  expect(waking!.log).toEqual(parked.log)
  expect(asleep!.sleeps).toBeGreaterThan(0)
  expect(waking!.sleeps).toBeGreaterThan(0)
  return asleep!
}
