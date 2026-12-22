// The browser side: start a system, check its output, then time commands.
import { ForkPlacement, Mark, type HostOptions, type Program } from "../guest/worker-host.ts"
import { forkParts } from "../guest/fork.ts"
import { giveMemory } from "../guest/given-memory.ts"
import { FORKING, NAMES } from "../harness/names.ts"
import { Kernel } from "../kernel/kernel.ts"
import { G, KERNEL_BYTES, PAGE_OWNER } from "../kernel/layout.ts"
import type { Command, Outcome } from "./driver.ts"
import { growOnDemand } from "./grow.ts"
import type { Target } from "./killer.ts"
import { holderGone } from "./lifetime.ts"
import { EXPECTED, SCRIPT } from "./script.ts"
import { Idle, type Setup } from "./worker.ts"

const HUNG_MS = 10_000
const HANG_LOOK_MS = 5_000
const round = (value: number) => Number(value.toFixed(4))
const at = (sorted: readonly number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!
export const summary = (samples: readonly number[]) => {
  const sorted = samples.toSorted((a, b) => a - b)
  return { n: sorted.length, p10: round(at(sorted, 0.1)), p50: round(at(sorted, 0.5)), p95: round(at(sorted, 0.95)) }
}

const loaded = new Map<boolean, Promise<Program[]>>()
async function load(name: string, given: boolean): Promise<Program> {
  const bytes = new Uint8Array(await (await fetch(`/programs/${name}.wasm`)).arrayBuffer())
  const changed = given ? giveMemory(bytes) : undefined
  const program = { name, module: await WebAssembly.compile(changed?.bytes ?? bytes), memory: changed?.limits }
  if (!(FORKING as readonly string[]).includes(name)) return program
  const companion = await WebAssembly.compile(await (await fetch(`/companions/${name}.wasm`)).arrayBuffer())
  return { ...program, fork: forkParts(bytes, companion) }
}
/** The programs as released, or changed to take their memory from the host. */
export function programs(given = false): Promise<Program[]> {
  const known = loaded.get(given) ?? Promise.all(NAMES.map((name) => load(name, given)))
  loaded.set(given, known)
  return known
}

export interface SystemOptions extends Partial<HostOptions> {
  readonly workers?: number
  readonly idle?: Idle
  /** Programs take their memory from their Worker, which keeps it for the next one. */
  readonly givenMemory?: boolean
  /** Start more Workers when all are taken. Not for `Idle.Message`, whose ports are fixed. */
  readonly grow?: boolean
  /** Each Worker holds a Web Lock for life, so that its end can be proven. */
  readonly provable?: boolean
}

export class System {
  readonly shared = new SharedArrayBuffer(KERNEL_BYTES)
  readonly marks = new SharedArrayBuffer(16 + 16 * 40_000)
  readonly workers = new Set<Worker>()
  /** The pool Workers by number, for a test that kills them. */
  readonly targets = new Map<number, Target>()
  /** Starts the pool Worker with the given number. */
  add!: (worker: number) => Promise<Target>
  private readonly lockNames: string[] = []
  private driver!: Worker
  private stopGrowing: (() => number) | undefined

  static async start(options: SystemOptions = {}): Promise<System> {
    const system = new System()
    const count = (options.workers ?? 8) + 1
    const idle = options.idle ?? Idle.Block
    const ports = idle === Idle.Message ? mesh(count) : undefined
    const list = await programs(options.givenMemory)
    const start = async (worker: number) => {
      const made = new Worker("/worker.js", { type: "module" })
      system.workers.add(made)
      const lockName = options.provable ? `worker-${Math.random()}` : undefined
      if (lockName) system.lockNames.push(lockName)
      const mine = ports?.[worker]
      const setup: Setup = {
        role: worker === 0 ? "driver" : "pool",
        shared: system.shared,
        worker,
        programs: list,
        files: {},
        idle,
        lockName,
        ports: mine,
        options: {
          fork: options.fork ?? ForkPlacement.Home,
          reuse: options.reuse ?? true,
          spins: options.spins ?? 2000,
          trace: false,
          napMs: options.napMs,
          keepMemories: options.keepMemories,
          pipeBlocks: options.pipeBlocks,
          marks: options.marks ? system.marks : undefined,
        },
      }
      await new Promise((resolve, reject) => {
        made.onmessage = resolve
        made.onerror = (event) => reject(new Error(`worker ${worker}: ${event.message}`))
        made.postMessage(setup, (mine ?? []).filter((port) => port !== undefined))
      })
      const target: Target = {
        terminate: () => {
          system.workers.delete(made)
          made.terminate()
        },
        gone: () => holderGone(lockName!),
      }
      return { made, target }
    }
    system.add = async (worker) => (await start(worker)).target
    const started = await Promise.all(Array.from({ length: count }, (_, worker) => start(worker)))
    system.driver = started[0]!.made
    for (const [worker, { target }] of started.entries()) if (worker > 0) system.targets.set(worker, target)
    if (options.grow) system.stopGrowing = growOnDemand(system.shared, count - 1, start)
    return system
  }

  run(command: Command): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      const hung = setTimeout(() => void this.lookAtHang().then((state) => reject(new Error(`hung: ${command.argv.join(" ").slice(0, 80)}\n${state}`))), HUNG_MS)
      this.driver.onmessage = ({ data }) => {
        clearTimeout(hung)
        if (data.failed) reject(new Error(data.failed))
        else resolve(data)
      }
      this.driver.postMessage(command)
    })
  }

  /** The tables now, and whether anything starts within some more seconds. */
  private async lookAtHang(): Promise<string> {
    const kernel = new Kernel(this.shared, PAGE_OWNER)
    const started = () => Atomics.load(kernel.words, G.NextPid)
    const first = started()
    const lines = kernel.describe()
    await new Promise((resolve) => setTimeout(resolve, HANG_LOOK_MS))
    return [`${first} processes, ${HANG_LOOK_MS} ms later ${started()}`].concat(lines).join("\n")
  }

  shell(script: string, times = 1): Promise<Outcome> {
    return this.run({ argv: ["dash", "-c", script], times })
  }

  /** Answers how many Workers there were in the end. */
  stop(): number {
    const size = this.stopGrowing?.() ?? this.workers.size - 1
    new Kernel(this.shared, PAGE_OWNER).dismissAll()
    for (const worker of this.workers) worker.terminate()
    return size
  }

  /** Stops, and answers how long it took until every Worker was really gone. Only for `provable`. */
  async stopAndWait(): Promise<number> {
    const from = performance.now()
    this.stop()
    await Promise.all(this.lockNames.map(holderGone))
    return performance.now() - from
  }

  takeMarks(): { kind: Mark; at: number }[] {
    const count = Atomics.exchange(new Int32Array(this.marks, 0, 1), 0, 0)
    const values = new Float64Array(this.marks)
    return Array.from({ length: count }, (_, i) => ({ kind: values[1 + i * 2]! as Mark, at: values[2 + i * 2]! }))
  }
}

function mesh(count: number): (MessagePort | undefined)[][] {
  const ports: (MessagePort | undefined)[][] = Array.from({ length: count }, () => [])
  for (let a = 0; a < count; a++)
    for (let b = a + 1; b < count; b++) {
      const { port1, port2 } = new MessageChannel()
      ports[a]![b] = port1
      ports[b]![a] = port2
    }
  return ports
}

export const loop = (count: number, body: string) => `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done`
export const PIPELINE = "echo hello | cat | cat | wc -c"

/** Each command from the shell's fork call until its wait returns, split into steps. */
function steps(marks: { kind: Mark; at: number }[]) {
  const commands: number[][] = []
  let open: number[] | undefined
  // In the order the shared counter gave them. Browser clocks are too coarse to sort by.
  for (const { kind, at: time } of marks) {
    if (kind === Mark.ForkCalled) open = []
    if (!open) continue
    open[kind] = time
    if (kind !== Mark.Collected) continue
    commands.push(open)
    open = undefined
  }
  const span = (from: Mark, to: Mark) => {
    const values = commands.map((command) => command[to]! - command[from]!).filter((value) => Number.isFinite(value))
    return values.length > 0 ? summary(values) : undefined
  }
  const names = Object.values(Mark).filter((value) => typeof value === "number") as Mark[]
  return {
    total: span(Mark.ForkCalled, Mark.Collected),
    parts: Object.fromEntries(names.slice(1).map((mark) => [`${Mark[mark - 1]} to ${Mark[mark]}`, span(mark - 1, mark)])),
  }
}

async function time(system: System, count: number, rounds: number) {
  const per = async (body: string, n: number) => {
    const { ms, output, status } = await system.shell(loop(n, body), rounds)
    if (status !== 0) throw new Error(`${body}: status ${status} ${output.slice(0, 200)}`)
    return { ...summary(ms.map((value) => value / n)), commands: n * rounds }
  }
  const empty = await per(":", count)
  system.takeMarks()
  const clear = await per("clear", count)
  const clearSteps = steps(system.takeMarks())
  const cat = await per("cat /dev/null", count)
  const catSteps = steps(system.takeMarks())
  const pipeline = await per(PIPELINE, Math.ceil(count / 4))
  const atPrompt = await typed(system, 60, 50)
  const firstOfShell = await newShell(system, 30, 50)
  return { empty, clear, clearSteps, cat, catSteps, pipeline, atPrompt, firstOfShell }
}

const CLEARED = "\u001b[H\u001b[2J\u001b[3J"

/** One shell that gets a command after every pause, as at a prompt: Workers sleep and the CPU has slowed down. */
async function typed(system: System, count: number, gapMs: number) {
  system.takeMarks()
  const { ms, output } = await system.run({ argv: ["dash"], typed: { line: "clear\n", answer: CLEARED.length, gapMs }, times: count })
  if (output !== CLEARED.repeat(count)) throw new Error(`typed: ${JSON.stringify(output.slice(0, 200))}`)
  return { gapMs, ...steps(system.takeMarks()), lineToOutput: summary(ms.slice(1)) }
}

/** The first command of a new shell after a pause. */
async function newShell(system: System, count: number, gapMs: number) {
  const shellMs: number[] = []
  system.takeMarks()
  for (let i = 0; i < count; i++) {
    await new Promise((resolve) => setTimeout(resolve, gapMs))
    const { ms, status } = await system.shell("clear; :")
    if (status !== 0) throw new Error(`clear: status ${status}`)
    shellMs.push(ms[0]!)
  }
  return { gapMs, ...steps(system.takeMarks()), startShellAndClear: summary(shellMs) }
}

export const VARIANTS: Record<string, SystemOptions> = {
  "home, instance reused": { fork: ForkPlacement.Home, reuse: true },
  "home, new instance": { fork: ForkPlacement.Home, reuse: false },
  "away": { fork: ForkPlacement.Away },
  "away, idle async": { fork: ForkPlacement.Away, idle: Idle.Async },
  "stay": { fork: ForkPlacement.Stay },
  "home, idle async": { fork: ForkPlacement.Home, idle: Idle.Async },
  "home, idle message": { fork: ForkPlacement.Home, idle: Idle.Message },
  "home, new instance, naps": { fork: ForkPlacement.Home, reuse: false, napMs: 100 },
  "home, naps": { fork: ForkPlacement.Home, napMs: 100 },
  "auto, given memory, naps": { fork: ForkPlacement.Auto, givenMemory: true, napMs: 100 },
  "home, given memory, naps": { fork: ForkPlacement.Home, givenMemory: true, napMs: 100 },
  "stay, given memory, naps": { fork: ForkPlacement.Stay, givenMemory: true, napMs: 100 },
  "home, given memory": { fork: ForkPlacement.Home, givenMemory: true },
  "stay, given memory": { fork: ForkPlacement.Stay, givenMemory: true },
  "auto, given memory": { fork: ForkPlacement.Auto, givenMemory: true },
  "away, given memory": { fork: ForkPlacement.Away, givenMemory: true },
  "home, no spin": { fork: ForkPlacement.Home, spins: 0 },
}
export const ALONE: SystemOptions = { fork: ForkPlacement.Alone, workers: 1, pipeBlocks: 16 }

interface Request {
  readonly mode?: "check" | "time"
  readonly variants?: readonly string[]
  readonly count?: number
  readonly rounds?: number
}

;(globalThis as any).runBench = async ({ mode = "check", variants = Object.keys(VARIANTS), count = 50, rounds = 12 }: Request) => {
  const results: Record<string, unknown> = {}
  for (const name of variants) {
    const system = await System.start({ ...VARIANTS[name], provable: true, marks: mode === "time" ? (true as never) : undefined })
    try {
      const first = await system.shell(SCRIPT)
      const second = await system.shell(SCRIPT)
      const wrong = [first, second].find((run) => run.output !== EXPECTED || run.status !== 0 || run.audit.length > 0)
      if (wrong) throw new Error(`wrong result: ${JSON.stringify(wrong)}`)
      results[name] = { script: "same as native", scriptMs: [first.ms[0], second.ms[0]].map((ms) => round(ms!)), ...(mode === "time" ? await time(system, count, rounds) : {}) }
    } catch (error) {
      results[name] = { failed: String((error as Error).message ?? error) }
    }
    // Terminated Workers may live on for a while, and their memories count.
    Object.assign(results[name]!, { goneMs: round(await system.stopAndWait()) })
  }
  return results
}
