// Runs shell commands while Workers die, then checks that the system is whole.
import { Kernel } from "../kernel/kernel.ts"
import { PAGE_OWNER } from "../kernel/layout.ts"
import type { Outcome } from "../shell/driver.ts"
import { Killer, type Target } from "../shell/killer.ts"
import { EXPECTED, SCRIPT } from "../shell/script.ts"

const LOOPING = "while :; do :; done"
const SAID = /^(Killed|Terminated)\n/gm
/** Programs killed by the shell. The kill marks the process, and its own Worker ends it at the next check. */
export const PROGRAM_KILLS: readonly (readonly [name: string, script: string, out: string])[] = [
  ["loops without calls", `${LOOPING} & p=$!; kill -9 $p; wait $p; echo $?`, "137\n"],
  ["loops, SIGTERM", `${LOOPING} & p=$!; kill $p; wait $p; echo $?`, "143\n"],
  ["writes all the time", "seq 1 1000000000 > /dev/null & p=$!; kill -9 $p; wait $p; echo $?", "137\n"],
  ["sleeps on a pipe", `${LOOPING} | cat & p=$!; kill -9 $p; kill -9 $((p-1)); wait $p; echo $?`, "137\n"],
]
const WORK: readonly (readonly [script: string, out: string])[] = [
  ["i=0; while [ $i -lt 10 ]; do clear; i=$((i+1)); done; echo", "\u001b[H\u001b[2J\u001b[3J".repeat(10) + "\n"],
  ["for i in 1 2 3 4 5; do echo hello | cat | cat | wc -c; done", "6\n".repeat(5)],
  ["seq 1 20000 | sort -r | cat | head -n 1", "9999\n"],
  ["for i in 1 2 3; do x=$(echo cap | cat); echo $x; (exit 3); echo $?; done", "cap\n3\n".repeat(3)],
]

export interface Scenario {
  readonly shared: SharedArrayBuffer
  readonly live: Map<number, Target>
  readonly start: (worker: number) => Promise<Target>
  /** Runs a script. Fails if it hangs. */
  readonly shell: (script: string, times?: number) => Promise<Outcome>
  readonly condemn: number
  readonly restMs: number
  readonly seconds: number
}
const summary = (samples: number[]) => {
  samples.sort((a, b) => a - b)
  const at = (q: number) => Number((samples[Math.min(samples.length - 1, Math.floor(samples.length * q))] ?? NaN).toFixed(2))
  return { n: samples.length, p50: at(0.5), p95: at(0.95), worst: at(1) }
}

export async function killScenario({ shared, live, start, shell, condemn, restMs, seconds }: Scenario) {
  const kernel = new Kernel(shared, PAGE_OWNER)
  const failures: string[] = []
  const programKillMs: Record<string, unknown> = {}
  for (const [name, script, out] of PROGRAM_KILLS) {
    const { output, ms } = await shell(script, 40)
    if (output.replace(SAID, "") !== out) failures.push(`${name}: ${JSON.stringify(output)}`)
    programKillMs[name] = summary(ms)
  }
  const base = kernel.counts()
  const seen = { right: 0, shellKilled: 0, partKilled: 0 }
  const ms: number[] = []
  const killer = new Killer({ kernel, live, start, condemn, restMs })
  const end = performance.now() + seconds * 1000
  for (let i = 0; performance.now() < end; i++) {
    const [script, out] = WORK[i % WORK.length]!
    const run = await shell(script).catch((error: Error) => String(error.message))
    if (typeof run === "string") {
      failures.push(run, ...kernel.describe())
      break
    }
    ms.push(run.ms[0]!)
    if (run.output === out && run.status === 0) seen.right++
    else if (run.status !== 0) seen.shellKilled++
    else seen.partKilled++
  }
  await killer.stop()
  for (let i = 0; i < 100 && kernel.counts().processes > base.processes; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  const after = kernel.counts()
  if (JSON.stringify(after) !== JSON.stringify(base)) failures.push(`left behind: ${JSON.stringify(after)}, before: ${JSON.stringify(base)}`)
  failures.push(...(await kernel.auditLive()))
  if (failures.length === 0) {
    const check = await shell(SCRIPT)
    if (check.output !== EXPECTED) failures.push(`script differs: ${JSON.stringify(check.output)}`)
  }
  return {
    ...killer.counts,
    commands: ms.length,
    ...seen,
    commandMs: summary(ms),
    replacedMs: summary(killer.replacedMs),
    goneMs: summary(killer.goneMs),
    programKillMs,
    failures: failures.slice(0, 20),
  }
}
