import { EAGAIN, EINTR } from "../../../core/control/errno.js"
import { SleepWaitKind, type SleepWait } from "../../../core/control/sleep.js"
import type { RuntimeWorkerRequest, SleepRestoreSource } from "../../../browser/worker/contracts.js"
import { workerEntrypoints } from "../../../browser/worker/image-lifetime.js"
import type { HiddenWake } from "../../../browser/worker/sleep/wake.js"
import { ResourceKind } from "../../../proc/owner/resource-kind.js"
import {
  changeSignalMask,
  setSignalDisposition,
  signalBit,
  SignalDisposition,
  SignalMaskHow,
  takeSignal,
} from "../../../proc/signals.js"
import {
  encodeOwnerTtyAbandonRead,
  encodeOwnerTtyRead,
  encodeOwnerTtyWrite,
  TtyWait,
  type TtyWakeRead,
} from "../../../proc/tty/endpoint.js"
import { Signal } from "../../../proc/types.js"
import { ImageEnded, Interrupted, ProgramImage, Withdrawn, type Reply } from "./program-image.js"
import { memoryOf, stateIn, type ProgramState } from "./program-memory.js"
import { EXIT, IDLE_MS, READY, RESTARTS, says, SIGNALED } from "./program-words.js"

const READ_BYTES = 256
/** The read of a program that was refused a sleep names this instead of a sleep. */
const NO_SLEEP = 0

/** What the program was doing when it left its last wait to sleep. */
interface Retry {
  readonly sleepId: number
  readonly refused: boolean
}

interface Endpoint {
  readonly endpointId: number
  readonly generation: number
}

function terminalOf({ runtimeProcess }: RuntimeWorkerRequest): Endpoint {
  const resources = runtimeProcess!.resources as readonly (Endpoint & { readonly kind: string })[]
  const terminal = resources.find(({ kind }) => kind === ResourceKind.TTY)
  if (!terminal) throw new Error("The program has no terminal")
  return terminal
}

function endpointOf(source: SleepRestoreSource): Endpoint {
  if (source.wait.kind !== SleepWaitKind.READ) throw new Error("The program slept in no read")
  return source.wait
}

/** A program that reads lines from its terminal, answers each, and exits when a line says so. */
class Reader {
  private readonly idleMs: number
  private readonly restarts: boolean

  constructor(
    private readonly image: ProgramImage,
    private readonly terminal: Endpoint,
    private readonly state: ProgramState,
  ) {
    const { env } = image.request
    this.idleMs = Number(env[IDLE_MS])
    this.restarts = env[RESTARTS] === "1"
  }

  /** Say that the program takes signals from now on. */
  async greet(): Promise<void> {
    await this.write(this.answer(READY, this.state.lines))
  }

  /** Until it exits, with its status, or falls asleep. */
  async run(retry: Retry | undefined): Promise<number | undefined> {
    let resumed = retry
    for (;;) {
      const status = await this.answerLines()
      if (status !== undefined) return status
      const text = await this.read(resumed)
      if (text === undefined) return undefined
      resumed = undefined
      this.state.rest += text
    }
  }

  private async answerLines(): Promise<number | undefined> {
    const lines = this.state.rest.split("\n")
    this.state.rest = lines.pop()!
    for (const line of lines) {
      this.state.lines += 1
      await this.write(this.answer(line, this.state.lines))
      if (line.startsWith(EXIT)) return Number(line.slice(EXIT.length))
    }
    return undefined
  }

  /** `read()`, during which the program may sleep: then there is no text, and none of it is lost. */
  private async read(resumed: Retry | undefined): Promise<string | undefined> {
    let retry = resumed
    for (;;) {
      const text = await this.call(retry).catch(tokenOf)
      if (typeof text === "string") return text
      retry = undefined
      if (text === undefined) continue
      if (await this.sleep(text)) return undefined
      retry = { sleepId: NO_SLEEP, refused: true }
    }
  }

  private sleep({ token }: Withdrawn): Promise<boolean> {
    const { endpointId, generation } = this.terminal
    const kind = SleepWaitKind.READ
    const wait: SleepWait = { kind, endpointId, generation, maxBytes: READ_BYTES }
    return this.image.sleep(wait, token, memoryOf(this.state))
  }

  /** One call of `read()`, as `proc/abi/sleep.ts` makes it. No text when a signal ended it. */
  private async call(retry: Retry | undefined): Promise<string | undefined> {
    let probe = retry !== undefined
    for (;;) {
      const reply = await this.attempt(retry, probe).catch(interruption)
      if (reply && reply.result !== -EINTR) return this.textOf(reply)
      probe = false
      if (!this.restarts)
        await this.image.ask(encodeOwnerTtyAbandonRead(), false).catch(interruption)
      await this.handleSignals()
      if (!this.restarts) return undefined
    }
  }

  private async attempt(retry: Retry | undefined, probe: boolean): Promise<Reply> {
    const { control } = this.image
    const idle = control && !retry?.refused ? { control, idleMs: this.idleMs } : undefined
    const wakeRead = this.wakeRead(retry, idle !== undefined)
    if (probe) {
      await this.image.whileStopped()
      const reply = await this.image.ask(this.readFrame(TtyWait.WAKE_PROBE, wakeRead), false)
      if (reply.result !== -EAGAIN) return reply
    }
    return this.image.ask(this.readFrame(TtyWait.BLOCK, wakeRead), true, idle)
  }

  private wakeRead(retry: Retry | undefined, idle: boolean): TtyWakeRead | undefined {
    if (retry) return { sleepId: retry.sleepId, nonblocking: false }
    return idle ? { nonblocking: false } : undefined
  }

  private readFrame(wait: TtyWait, wakeRead: TtyWakeRead | undefined): Uint8Array {
    return encodeOwnerTtyRead(this.terminal.endpointId, READ_BYTES, wait, false, false, wakeRead)
  }

  private async handleSignals(): Promise<void> {
    const { signalState, interrupt } = this.image.row.signals
    for (;;) {
      const signal = takeSignal(signalState, interrupt)
      if (signal === 0) return
      // As `sigaction` does it, no second one interrupts the handler.
      changeSignalMask(signalState, SignalMaskHow.BLOCK, signalBit(signal))
      this.state.signals += 1
      await this.write(this.answer(SIGNALED, this.state.signals))
      changeSignalMask(signalState, SignalMaskHow.UNBLOCK, signalBit(signal), interrupt)
    }
  }

  private answer(line: string, count: number): string {
    return says(line, count, this.image.descriptors().length)
  }

  private async write(text: string): Promise<void> {
    let rest = new TextEncoder().encode(text)
    while (rest.length > 0) {
      const frame = encodeOwnerTtyWrite(this.terminal.endpointId, rest, TtyWait.BLOCK)
      const reply = await this.image.ask(frame, true).catch(interruption)
      if (reply && reply.result !== -EINTR) rest = rest.subarray(this.countOf(reply))
      else await this.handleSignals()
    }
  }

  private textOf(reply: Reply): string {
    this.countOf(reply)
    return new TextDecoder().decode(reply.payload)
  }

  private countOf({ result }: Reply): number {
    if (result >= 0) return result
    // The owner refuses all that a killed process still asked for.
    this.image.checkAlive()
    throw new Error(`The terminal refused a call: ${result}`)
  }
}

function tokenOf(error: unknown): Withdrawn {
  if (error instanceof Withdrawn) return error
  throw error
}

/** A signal may also end the call before it has an answer. */
function interruption(error: unknown): undefined {
  if (!(error instanceof Interrupted)) throw error
}

async function startReader(image: ProgramImage): Promise<number | undefined> {
  await image.start()
  setSignalDisposition(image.row.signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  const state = { lines: 0, signals: 0, rest: "" }
  const reader = new Reader(image, terminalOf(image.request), state)
  await reader.greet()
  return reader.run(undefined)
}

/** The code of a wake comes over the network, as it does for a real program. */
async function resumeReader(image: ProgramImage, wake: HiddenWake): Promise<number | undefined> {
  const { source } = wake
  await Promise.all([
    import("../../../browser/worker/continuation.js"),
    import("../../../browser/worker/restore.js"),
  ])
  const { memory } = source.snapshot
  if (memory?.kind !== "dense") throw new Error("The program's memory is gone")
  const state = stateIn(memory.data)
  await image.resume(wake)
  const retry = { sleepId: source.wake.sleepId, refused: false }
  return new Reader(image, endpointOf(source), state).run(retry)
}

/** Stands in for `bootstrapAllocated` of `browser/worker.ts`. */
const run: Parameters<typeof workerEntrypoints>[0] = async (
  request,
  _executor,
  _host,
  { postToHost },
  _allocateShared,
  _operations,
  _loads,
  _devices,
  wake,
) => {
  const image = new ProgramImage(request, postToHost)
  try {
    const status = await (wake ? resumeReader(image, wake) : startReader(image))
    if (status !== undefined) image.finish(status)
  } catch (error) {
    if (wake?.hidden) {
      image.detach()
      throw error
    }
    if (!(error instanceof ImageEnded)) throw error
    image.finish(undefined)
  }
  return undefined
}

export function preloadImage(): void {}
export function preloadThread(): void {}

export const { bootstrap, bootstrapPreview1, bootstrapObservedPreview1 } = workerEntrypoints(run)
