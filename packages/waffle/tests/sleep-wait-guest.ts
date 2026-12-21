import { WasmSleepImport } from "../memory/wasm-format.js"
import { expect } from "bun:test"
import { DispatchFlags } from "../core/control/signal-restart.js"
import {
  SLEEP_CONTROL_BYTES,
  SleepControl,
  type SleepHooks,
  type SleepWait,
} from "../core/control/sleep.js"
import { RIGHTS_ALL } from "../core/rights.js"
import { Wasi } from "../core/wasi.js"
import { EVENTTYPE_FD_READ } from "../core/wasi/constants.js"
import { Iovec } from "../core/wasi/layout.js"
import { SubscriptionFdReadwrite, SubscriptionRecord } from "../core/wasi/poll-layout.js"
import { ProcessABI } from "../proc/abi.js"
import { createSleepImports } from "../proc/abi/sleep.js"
import { runMaskedPoll } from "../proc/abi/ppoll.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerLaneView,
  OwnerRequestLane,
} from "../proc/owner/lane.js"
import { decodeOwnerRequestFrame } from "../proc/owner/request-codec.js"
import {
  changeSignalMask,
  requestSignal,
  SignalClaim,
  signalMask,
  signalPending,
  takeSignal,
  wakeParkWord,
} from "../proc/signals.js"
import { runOwnerTtyLaneBlocking, type OwnerTtyLaneContext } from "../proc/tty/client.js"
import {
  createOwnerTtyTransport,
  TtyOwnerRequestKind,
  type TtyEndpoint,
} from "../proc/tty/endpoint.js"
import {
  allocateTtyTable,
  createDefaultTermios,
  encodeTermios,
  TERMIOS_BYTES,
  TtyRole,
  TtyTableView,
  TtyTableWriter,
} from "../proc/tty/table.js"
import { Signal } from "../proc/types.js"
import { makeBaseService } from "./fixtures/process-service-stub.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { dispatcherOf, transport, viewOf } from "./fixtures/signal-return-host.js"

export const Mem = {
  SUBS: 16,
  EVENTS: 256,
  COUNT: 512,
  MASK: 520,
  IOV: 544,
  FIRST: 640,
  SECOND: 680,
} as const
export const UNTOUCHED = 0xdecafbad
export const TOKEN = 7
export const SLEEP_ID = 42
export const IDLE_MS = 2000
export const START_MS = 120
const TTY = { slot: 0, endpointId: 8, generation: 2, role: TtyRole.SLAVE } as const
const four = ["i32", "i32", "i32", "i32"] as const
const proc = guestModule("runtime_proc", [
  { name: WasmSleepImport.READ, parameters: four },
  { name: WasmSleepImport.PPOLL, parameters: [...four, "i32"] },
])
const preview = guestModule("wasi_snapshot_preview1", [
  { name: "fd_read", parameters: four },
  { name: "poll_oneoff", parameters: four },
])

/** A real owner lane. The test plays the owner synchronously at park boundaries. */
export class SleepGuest implements SleepHooks {
  readonly idleSleepTimeoutMs = IDLE_MS
  readonly control = new SleepControl(new SharedArrayBuffer(SLEEP_CONTROL_BYTES))
  readonly signals = transport()
  readonly dispatcher = dispatcherOf(viewOf(this.signals))
  readonly park = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  readonly memory = new WebAssembly.Memory({ initial: 4 })
  readonly view = new DataView(this.memory.buffer)
  readonly area = allocateOwnerRequestArea()
  readonly owner = new OwnerLaneView(this.area)
  readonly doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  readonly lane = new OwnerRequestLane(this.area, this.doorbell)
  readonly table = allocateTtyTable()
  readonly writer = new TtyTableWriter(this.table)
  readonly termios = createDefaultTermios()
  readonly frames: ReturnType<typeof decodeOwnerRequestFrame>[] = []
  readonly masks: bigint[] = []
  readonly handled: number[] = []
  readonly waits: number[] = []
  readonly wasi: Wasi
  readonly abi: ProcessABI
  readonly terminal: TtyEndpoint
  readonly fd: number
  readonly guest: WebAssembly.Instance
  readonly raw: WebAssembly.Instance
  now = START_MS
  outermost = true
  refused = false
  pending?: SleepWait
  tokens: number[] = []
  hints = 0
  refusals = 0
  onAdvertise = () => {}
  onHandler: () => number = () => DispatchFlags.RAN
  onCheck = () => {}
  onWait: (ms: number) => void = () => {
    throw new Error("unexpected park")
  }

  constructor(participating = true) {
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
      checkRefusal: () => this.refusals++,
      signalDispatcher: this.dispatcher,
      interruptPending: () => signalPending(this.signals),
      park: this.park,
      wait: (_word, _expected, ms) => this.wait(ms),
    })
    this.abi = new ProcessABI({
      processIdentity: { pid: 10, parentPid: 1 },
      pid: 10,
      memory: this.memory,
      descriptors: this.wasi.descriptors,
      fs,
      wasi: this.wasi,
      ...(participating ? { sleep: this } : {}),
      sleepImports: createSleepImports,
      nowNs: () => BigInt(this.now) * 1_000_000n,
      signals: this.signals,
      signalDispatcher: this.dispatcher,
      park: this.park,
      service: makeBaseService({
        signalMask: (_pid, how, set) => {
          this.masks.push(set!)
          return changeSignalMask(this.signals.signalState, how, set!, this.signals.interrupt)
            .previous
        },
      }),
    })
    this.dispatcher.bind(() => {
      this.handled.push(takeSignal(this.signals.signalState, this.signals.interrupt))
      this.dispatcher.exitCritical()
      return this.onHandler()
    })
    namespaces.runtime_proc = this.abi.imports
    const bindings = { env: { memory: this.memory } }
    this.guest = new WebAssembly.Instance(proc, this.wasi.imports(proc, bindings))
    this.raw = new WebAssembly.Instance(preview, this.wasi.imports(preview, bindings))
    this.publish(false)
    this.terminal = this.createTerminal()
    this.fd = this.wasi.descriptors.open(this.terminal, RIGHTS_ALL, RIGHTS_ALL)
    this.subscription(EVENTTYPE_FD_READ)
    this.view.setUint32(Mem.COUNT, UNTOUCHED, true)
    this.view.setUint32(Mem.IOV, Mem.FIRST, true)
    this.view.setUint32(Mem.IOV + Iovec.BufLen, 1, true)
    this.view.setUint32(Mem.IOV + Iovec.Bytes, Mem.SECOND, true)
    this.view.setUint32(Mem.IOV + Iovec.Bytes + Iovec.BufLen, 3, true)
  }

  private createTerminal() {
    const context: OwnerTtyLaneContext = {
      owner: {
        ...this.area,
        doorbell: this.doorbell,
        fault: new SharedArrayBuffer(4),
        attachments: { postMessage() {} },
      },
      lane: this.lane,
      admission: new Int32Array(new SharedArrayBuffer(4)).fill(1),
      generation: 1,
      signals: this.signals,
      signalClaim: SignalClaim.MAIN,
      wake: this.park,
      checkAlive: () => this.onCheck(),
      wait: (_word, _expected, ms) => this.wait(ms),
    }
    const tty = createOwnerTtyTransport(
      new TtyTableView(this.table),
      (body, interruptible, sleep) => {
        const frame = decodeOwnerRequestFrame(body)
        if (frame.kind === TtyOwnerRequestKind.TTY_IOCTL) {
          const payload = new Uint8Array(TERMIOS_BYTES)
          encodeTermios(this.termios, payload)
          return { result: 0, payload }
        }
        this.frames.push(frame)
        return runOwnerTtyLaneBlocking(context, body, interruptible, sleep)
      },
      undefined,
      undefined,
      () => true,
    )
    return tty.wrapEndpoint(TTY, 0)
  }

  private wait(ms: number): void {
    if (this.waits.length > 8) throw new Error("park loop made no progress")
    this.waits.push(ms)
    this.onWait(ms)
  }

  publish(readable: boolean, writable = false, hangup = false) {
    this.writer.publish(TTY.slot, {
      generation: TTY.generation,
      live: true,
      openable: true,
      locked: false,
      uid: 1000,
      mode: 0o620,
      slaveEndpointId: TTY.endpointId,
      master: { readable: false, writable: true, hangup: false },
      slave: { readable, writable, hangup, nbytes: readable ? 1 : 0 },
    })
    wakeParkWord(this.park)
  }

  subscription(type: number, index = 0, fd = this.fd) {
    const at = Mem.SUBS + index * SubscriptionRecord.Bytes
    this.view.setUint8(at + SubscriptionRecord.Type, type)
    this.view.setUint32(at + SubscriptionFdReadwrite.Fd, fd, true)
  }

  get mask() {
    return signalMask(this.signals.signalState)
  }
  get count() {
    return this.view.getUint32(Mem.COUNT, true)
  }
  interrupt() {
    requestSignal(this.signals, Signal.SIGINT, true)
  }
  eligible() {
    return this.outermost
  }
  advertise() {
    this.hints++
    this.onAdvertise()
  }
  yield(wait: SleepWait, token: number) {
    expect(this.control.waitingSince()).toBeUndefined()
    this.lane.checkIdle()
    this.tokens.push(token)
    this.pending = wait
    this.dispatcher.enterCritical()
  }
  retry() {
    const wait = this.pending
    if (!wait) return
    this.pending = undefined
    this.dispatcher.exitCritical()
    if (this.refused) return { wait, refused: true }
    return { wait, refused: false, sleepId: SLEEP_ID }
  }

  pressure() {
    expect(this.control.request(TOKEN)).toBe(true)
    wakeParkWord(this.park)
  }

  claim() {
    const claim = this.owner.claim()
    if (!claim) throw new Error("no request")
    return claim.id
  }

  parkRead() {
    const id = this.claim()
    expect(this.owner.park(id)).toBe(true)
    wakeParkWord(this.park)
    return id
  }

  complete(id: number, result: number, bytes?: number[]) {
    this.owner.complete(id, result, bytes && Uint8Array.from(bytes))
    wakeParkWord(this.park)
  }

  read(fd = this.fd, out: number = Mem.COUNT) {
    return guestFunction(this.guest, WasmSleepImport.READ)(fd, Mem.IOV, 2, out)
  }
  rawRead(fd = this.fd) {
    return guestFunction(this.raw, "fd_read")(fd, Mem.IOV, 2, Mem.COUNT)
  }
  poll(mask = 0, count = 1, out: number = Mem.EVENTS) {
    return guestFunction(this.guest, WasmSleepImport.PPOLL)(Mem.SUBS, out, count, Mem.COUNT, mask)
  }
  rawPoll() {
    return guestFunction(this.raw, "poll_oneoff")(Mem.SUBS, Mem.EVENTS, 1, Mem.COUNT)
  }
  ppoll() {
    return runMaskedPoll(
      this.wasi.state,
      this.abi.signalBackend,
      Mem.SUBS,
      Mem.EVENTS,
      1,
      Mem.COUNT,
      Mem.MASK,
    )
  }
}
