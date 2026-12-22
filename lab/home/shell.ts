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
