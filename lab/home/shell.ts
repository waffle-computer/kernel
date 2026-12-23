/** What every host of the lab needs: run a script, time a loop of commands. */
import type { Launch } from "./kernel.ts"
import type { Kernel } from "./kernel.ts"
import { ENV } from "./load.ts"
import { Phases } from "./phases.ts"

export interface Result {
  readonly out: string
  readonly err: string
  readonly status: number
  readonly ms: number
}
const DASH = "/usr/bin/dash"
const SIGNALLED = 128

export async function sh(kernel: Kernel, script: string, more: Partial<Launch> = {}): Promise<Result> {
  const text = new TextDecoder()
  let out = ""
  let err = ""
  const started = performance.now()
  const exit = await kernel.run({
    argv: [DASH, "-c", script],
    env: ENV,
    cwd: "/work",
    stdout: (bytes) => void (out += text.decode(bytes)),
    stderr: (bytes) => void (err += text.decode(bytes)),
    ...more,
  })
  return { out, err, status: exit.signal ? SIGNALLED + exit.signal : exit.code, ms: performance.now() - started }
}

export interface LoopTime {
  readonly command: string
  readonly count: number
  /** Milliseconds per command, one per batch, with the empty loop taken off. */
  readonly batches: readonly number[]
  readonly phases: Record<string, number> | undefined
}

/** The time of `command`, run `count` times by one dash. The shell's own loop is measured and taken off. */
export async function loop(kernel: Kernel, command: string, count: number, batches: number, phases: boolean): Promise<LoopTime> {
  const script = (body: string): string => `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done; echo $i`
  const times: number[] = []
  if (phases) kernel.phases = new Phases()
  for (let batch = 0; batch < batches; batch++) {
    const empty = await sh(kernel, script(":"))
    if (phases) kernel.phases = kernel.phases ?? new Phases()
    const full = await sh(kernel, script(`${command} >/dev/null`))
    if (full.out !== `${count}\n` || full.err) throw new Error(`wrong output: ${JSON.stringify(full)}`)
    times.push((full.ms - empty.ms) / count)
  }
  const report = kernel.phases?.report(count * batches)
  kernel.phases = undefined
  return { command, count, batches: times, phases: report }
}

/** One program that starts `count` children with `posix_spawn`, no fork at all. Milliseconds per child. */
export async function spawnLoop(kernel: Kernel, program: string, count: number, batches: number): Promise<number[]> {
  const times: number[] = []
  for (let batch = 0; batch < batches; batch++) {
    const none = await sh(kernel, `guest spawn 0 ${program}`)
    const { out, ms } = await sh(kernel, `guest spawn ${count} ${program}`)
    if (out !== `${count}\n`) throw new Error(`spawn printed ${out}`)
    times.push((ms - none.ms) / count)
  }
  return times
}

export interface Storm {
  readonly commands: number
  /** Milliseconds per command, in steps of 500 commands. */
  readonly steps: readonly number[]
  readonly error: string | undefined
  readonly memories: { readonly made: number; readonly lent: number; readonly clearedBytes: number }
}
const STORM_STEP = 500

/** Commands without a pause, to see whether dead memories pile up. */
export async function storm(kernel: Kernel, command: string, commands: number, limitMs: number): Promise<Storm> {
  const steps: number[] = []
  let error: string | undefined
  const end = performance.now() + limitMs
  while (steps.length * STORM_STEP < commands && !error && performance.now() < end) {
    const { out, err, ms } = await sh(kernel, `i=0; while [ $i -lt ${STORM_STEP} ]; do ${command} >/dev/null || exit 9; i=$((i+1)); done; echo $i`)
    if (out !== `${STORM_STEP}\n`) error = `${out}${err}` || "a command failed"
    steps.push(ms / STORM_STEP)
  }
  const { made, lent, clearedBytes } = kernel.memories
  return { commands: steps.length * STORM_STEP, steps, error, memories: { made, lent, clearedBytes } }
}
