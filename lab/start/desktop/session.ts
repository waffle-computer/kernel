/**
 * Takes the place of `src/session/browser.ts` in a build of Waffle OS: the desktop is the real one, and the system under it is
 * this prototype. `init`, `hostctl`, their control socket, the terminals' readiness and the messages are Waffle OS's own.
 * What the real session does besides, such as downloads, a second tab or graphics, is not here.
 *
 * `?init=` says how `init` starts: `beside` the shell, which the page itself starts, or `first`, so that it starts the shell,
 * or `off`.
 */
import "../../terminals/install.ts"
import { terminalsOf } from "../../terminals/install.ts"
import { Kernel } from "../../combined/kernel/kernel.ts"
import { type End, stopByForce, whenOver } from "../../combined/over.ts"
import { PAGE_OWNER } from "../../combined/kernel/layout.ts"
import { type Screen, Screens } from "../../terminals/screen.ts"
import type { SessionPlan } from "../../terminals/session.ts"
import { deliverPowerAction, haltReasonForOutcome, messageForOutcome, POWER_SHUTDOWN_TIMEOUT_MS } from "waffle-os/session/guest-shutdown"
import { DEFAULT_INIT_TOML } from "waffle-os/session/etc"
import { HOST_SOCKET_PATH, HostControlServer, type InitLifecycleEvent, LifecycleEvent } from "waffle-os/session/host-control"
import type { CheckpointResult, HostCommandDelegate, StatusSnapshot } from "waffle-os/session/host-commands"
import type { ExtraTerminalCallbacks, ManagedTerminalPort } from "waffle-os/session/local-terminals"
import { HaltReason, Phase, type State } from "waffle-os/session/state"
import { type OutputSink, type TerminalGeometry, TerminalIo } from "waffle-os/session/terminal-io"
import { mark, Step } from "waffle-os/marks"
import { marks } from "../marks.ts"
import { Runtime } from "../runtime.ts"
import etc from "../shell/etc.json"
import type { SystemPlan } from "../shell/system.ts"
import type { Opened } from "../shell/worker.ts"
// Made by the script that builds this page.
import packed from "packed-programs"

const How = { BESIDE: "beside", FIRST: "first", OFF: "off" } as const
type How = (typeof How)[keyof typeof How]
const how = (new URLSearchParams(location.search).get("init") ?? How.BESIDE) as How
const INIT_WORKER = 1
const SIZE = { cols: 80, rows: 24 }
const INIT = "/sbin/init"
const SHELL = "bash"
const LISTENING = "lab:init-listens"
/** No terminal has this name yet, so `init` goes on without a shell of its own, as if somebody had closed the console. */
const NO_CONSOLE = "/dev/console"

const nameOf = (terminal: number): string => `/dev/pts/${terminal}`
const keyOf = (tty: string, generation: number): string => `${tty}#${generation}`

class LabSession {
  state: State = Object.freeze({ phase: Phase.Closed })
  readonly mirrors = undefined
  readonly terminalOpenError = undefined
  onChange?: (state: State) => void
  onPrimaryExited?: () => void
  onStopping?: () => Promise<void>

  private readonly runtime = new Runtime({ programs: packed, base: "/assets/", shell: SHELL, volume: "waffle-os", workers: 2, second: this.wantsInit ? this.programsOfInit : undefined })
  private readonly kernel: Kernel
  private readonly screens: Screens
  /** The terminal that `init` itself writes to, which the desktop calls the console. */
  readonly console = new TerminalIo(SIZE)
  private readonly control?: HostControlServer
  /** The terminal of the first shell. */
  private readonly first: Promise<number>
  private isFirstTaken = false
  /** What happens when the shell on a terminal ends. */
  private readonly ends = new Map<string, () => void>()
  private generation = 0
  private readonly over: Promise<End>

  constructor() {
    const { runtime } = this
    if (how === How.FIRST) this.first = this.startSystem()
    else this.first = runtime.call<Opened>("open", { argv: ["/usr/bin/bash", "--login"], env: etc.env, cwd: "/home/user", rows: SIZE.rows, columns: SIZE.cols } satisfies SessionPlan).then(({ terminal }) => terminal)
    if (how === How.BESIDE) void this.startSystem().then((terminal) => this.console.attach(this.endpoint(terminal)))
    this.kernel = runtime.kernel = new Kernel(runtime.memory, runtime.at, PAGE_OWNER)
    // The page's own thread may not sleep.
    this.kernel.mutex.mayPark = false
    this.screens = new Screens(terminalsOf(this.kernel))
    this.over = whenOver(this.kernel)
    void this.over.then(({ outcome, left }) => this.systemEnded(outcome, left))
    mark(Step.Runtime)
  }
  private get wantsInit(): boolean {
    return how !== How.OFF
  }
  private get programsOfInit(): readonly string[] {
    return how === How.FIRST ? ["init", SHELL] : ["init"]
  }
  private startSystem(): Promise<number> {
    const { port1, port2 } = new MessageChannel()
    const control = new HostControlServer({ port: port1, close: () => Promise.resolve() } as never, () => {}, { commands: this.commands, onLifecycleEvent: (event) => this.reported(event) })
    Object.assign(this, { control })
    const plan: SystemPlan = { socket: HOST_SOCKET_PATH, port: port2, argv: [INIT], env: {}, rows: SIZE.rows, columns: SIZE.cols, config: DEFAULT_INIT_TOML }
    const started = this.runtime.call<number>("system", plan, INIT_WORKER, [port2])
    void started.then((terminal) => control.setBootContext({ initImageGeneration: 1, consoleTty: how === How.FIRST ? nameOf(terminal) : NO_CONSOLE, consoleGeneration: 0 }))
    return started
  }
  private reported(event: InitLifecycleEvent): void {
    // Its first message, whatever it says, comes when it has done everything for its start.
    if (event.generation === 0) performance.mark(LISTENING)
    if (event.event === LifecycleEvent.TtyStarted) return
    this.ends.get(keyOf(event.tty, event.generation))?.()
  }
  /** One side of a terminal, as `TerminalIo` wants it. */
  private endpoint(terminal: number): Parameters<TerminalIo["attach"]>[0] {
    let screen!: Screen
    let end!: () => void
    const output = new ReadableStream<Uint8Array>({
      start: (controller) => {
        screen = this.screens.attach(terminal, (bytes) => controller.enqueue(bytes))
        end = () => controller.close()
      },
    })
    const write = (bytes: Uint8Array): number => {
      screen.type(bytes)
      return bytes.length
    }
    let isOpen = true
    const close = (): void => {
      if (!isOpen) return
      isOpen = false
      // What was printed last.
      this.screens.look(1 << terminal)
      screen.close()
      end()
    }
    return { output, write, reply: write, writable: () => Promise.resolve(), resize: (cols: number, rows: number) => screen.resize(rows, cols), close, closeAndDrain: () => Promise.resolve(close()) } as never
  }

  // What the desktop asks of a session

  private publish(state: State): void {
    this.state = Object.freeze(state)
    this.onChange?.(this.state)
  }
  openEarly(): void {}
  open(): Promise<void> {
    // The real session starts a new system in the same page.
    if (this.state.haltReason) location.reload()
    this.publish({ phase: Phase.Booting })
    this.publish({ phase: Phase.Ready, bootId: 1, backend: "opfs" })
    return Promise.resolve()
  }
  get canRequestTerminal(): boolean {
    return this.state.phase === Phase.Ready
  }
  get attached(): boolean {
    return this.console.attached
  }
  get output(): OutputSink | undefined {
    return this.console.output
  }
  set output(sink: OutputSink | undefined) {
    this.console.output = sink
  }
  resize(cols: number, rows: number): void {
    this.console.resize(cols, rows)
  }
  writeInput(bytes: Uint8Array): Promise<void> {
    return this.console.send(bytes)
  }
  writeReply(bytes: Uint8Array): Promise<void> {
    return this.console.reply(bytes)
  }
  /** The window's shell: the one that is running already, and later ones by way of `init`. */
  async openExtraTerminal(geometry: TerminalGeometry, { output, bindReply, onExited }: ExtraTerminalCallbacks): Promise<ManagedTerminalPort | null> {
    const isFirst = !this.isFirstTaken
    this.isFirstTaken = true
    const generation = isFirst ? 0 : ++this.generation
    const terminal = await (isFirst ? this.first : this.runtime.call<number>("terminal", { rows: geometry.rows, columns: geometry.cols }, INIT_WORKER))
    if (isFirst) mark(Step.Init)
    const tty = nameOf(terminal)
    const io = new TerminalIo(geometry)
    io.output = output
    bindReply?.((bytes) => io.reply(bytes))
    const ended = (): void => void io.closeAndDrain().then(onExited)
    this.ends.set(keyOf(tty, generation), ended)
    io.attach(this.endpoint(terminal))
    const isOurs = isFirst && how !== How.FIRST
    if (isOurs) void this.runtime.call("ended", { terminal }).then(ended)
    if (!isFirst) await this.control?.sendOpenTty(tty, generation)
    const close = async (): Promise<void> => {
      this.ends.delete(keyOf(tty, generation))
      await io.closeAndDrain()
      if (!isOurs) await this.control?.sendCloseTty(tty, generation)
    }
    return { tty, generation, io, close }
  }
  async checkpoint(): Promise<CheckpointResult> {
    const errno = await this.runtime.call<number>("save", undefined, this.wantsInit ? INIT_WORKER : 0)
    return errno === 0 ? { ok: true } : { ok: false, error: `errno ${-errno}` }
  }
  requestPowerAction(mode: "poweroff" | "halt" | "reboot"): Promise<void> {
    const boot = { result: this.over, forceStop: () => stopByForce(this.kernel) }
    return deliverPowerAction(boot as never, this.control, mode, POWER_SHUTDOWN_TIMEOUT_MS, () => this.state.phase === Phase.Ready)
  }
  /** `init` has ended the system, or ended itself. */
  private async systemEnded(outcome: End["outcome"], left: number): Promise<void> {
    // For the check, which finds it also after a restart.
    sessionStorage.setItem("lab:ended", JSON.stringify({ outcome, left }))
    const { ok, error } = (await this.checkpoint()) as { ok: boolean; error?: string }
    await this.onStopping?.()
    await this.runtime.stop()
    this.publish({ phase: Phase.Closed, haltReason: haltReasonForOutcome(outcome as never), message: messageForOutcome(outcome as never), synced: ok, saveError: error })
  }
  /** Graphics are not in this prototype. The desktop goes on without them. */
  openWayland(): Promise<never> {
    return Promise.reject(new Error("no display"))
  }
  async close(): Promise<void> {
    await this.onStopping?.()
    await this.runtime.stop()
    this.publish({ phase: Phase.Closed, haltReason: HaltReason.InitExited })
  }

  // What `hostctl` asks

  private get commands(): HostCommandDelegate {
    const missing = (): Promise<never> => Promise.reject(new Error("not in this prototype"))
    return {
      status: () => this.status(),
      listPrograms: () => packed.map(({ id, path, aliases }) => ({ name: id, package: id, path, aliases, state: { kind: "installed" } })),
      checkpoint: () => this.checkpoint(),
      installProgram: missing, cleanImages: missing, confirmReset: missing, confirmClean: missing, triggerReset: () => {},
    }
  }
  private async status(): Promise<StatusSnapshot> {
    const { cols, rows } = this.console.geometry
    const [estimate, persisted] = await Promise.all([navigator.storage.estimate(), navigator.storage.persisted()])
    return { cols, rows, backend: "opfs", total: packed.length, installed: packed.length, pending: 0, failed: 0, image: "prototype", generation: "1", held: [], storage: { estimate, persisted } as StatusSnapshot["storage"] }
  }
}
export const session = new LabSession()
// The steps of all Workers, for a measurement.
Object.assign(globalThis, { steps: () => marks })
