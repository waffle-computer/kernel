/** Kills Workers at random moments while shells run commands and change files, and checks everything afterwards. */
import { countsOf } from "../../packages/waffle/tests/kernel/audit/counts.ts"
import { checkHeld } from "../../packages/waffle/tests/kernel/audit/store.ts"
import type { Burial } from "./burial.ts"
import { Mishap, stuckAt } from "./core/mishap.ts"
import type { Result } from "./driver.ts"
import type { Script } from "./file-cases.ts"
import { W, WORKER_BASE, Doing, HOME, P, ProcState } from "../../packages/waffle/kernel/tables/layout.ts"
import type { System } from "./page.ts"
import { whoWaits } from "../../packages/waffle/tests/kernel/who-waits.ts"
import { auditLive, auditSystem } from "../../packages/waffle/tests/kernel/audit/kernel.ts"

export interface StormPlan {
  readonly seconds: number
  /** Share of kills that mark the Worker first. The others stop it anywhere, as a browser does that ends it. */
  readonly mark: number
  /** Longest rest between two kills. */
  readonly restMs: number
  readonly side: number
  /** Stores of the calls in `core/` within which a Worker stands still before it is ended. 0: end it wherever it is. */
  readonly inside?: number
  /** What the shells do instead of the usual commands. */
  readonly work?: readonly Script[]
  /** A shell ends with this status when it could not even begin its script. No script does. */
  readonly notBegun?: number
}
const ARRIVE_MS = 400
/** Whether Worker `number` came to a stop inside a call. An idle one does not. */
async function isStuck(system: System, number: number, steps: number): Promise<boolean> {
  const { words } = system.kernel
  void system.call("arm", [Math.floor(Math.random() * steps), Mishap.STUCK], undefined, number).catch(() => undefined)
  for (const end = performance.now() + ARRIVE_MS; performance.now() < end; ) {
    if (Atomics.load(words, stuckAt(number)) === Doing.Stuck) return true
    await sleep(1)
  }
  return false
}
/** In one line. Reads without the lock, so a process that just begins or ends may look odd. */
function stateOf({ kernel, remotes }: System): string {
  const { words } = kernel
  const workers = Array.from(remotes.keys(), (number) => {
    const row = WORKER_BASE + number * W.WORDS
    return `${number} ${Doing[words[row + W.Doing]!]} with ${words[row + W.Active]} active`
  })
  const processes: string[] = []
  for (let slot = 0; slot < kernel.procHigh; slot++) {
    const state = kernel.proc(slot, P.State)
    if (state !== ProcState.Free) processes.push(`${kernel.proc(slot, P.Pid)} ${ProcState[state]} in ${kernel.proc(slot, P.Worker)}`)
  }
  return `lock ${kernel.mutex.holder}; Workers ${workers.join(", ")}; processes ${processes.join(", ")}`
}
const COPIES = 40
const HANG_MS = 15_000
const WORK: readonly Script[] = [
  ["for i in 1 2 3 4 5; do echo hello | cat | cat | wc -c; done", "6\n".repeat(5)],
  ["i=0; while [ $i -lt 10 ]; do clear; i=$((i+1)); done; echo", `${"\u001b[H\u001b[2J\u001b[3J".repeat(10)}\n`],
  ["seq 1 20000 | sort -r | cat | head -n 1", "9999\n"],
  ["d=c$$; cp -r /tree $d; find $d -type f | wc -l; rm -r $d", `${COPIES}\n`],
  ["f=l$$; for m in a b c; do files append $f $m 60 & done; wait; wc -c <$f; rm $f", `${3 * 60 * 32}\n`],
  ["(i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo $i) & (i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo $i) & wait", "20000\n20000\n"],
]
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function storm(system: System, { seconds, mark, restMs, side, inside = 0, work = WORK, notBegun }: StormPlan) {
  const failures: string[] = []
  const counts = { inside: 0, scripts: 0, right: 0, hit: 0, kills: 0, marked: 0, held: 0, undone: 0, finished: 0 }
  const overMs: number[] = []
  const goneMs: number[] = []
  const end = performance.now() + seconds * 1000
  for (let i = 0; i < COPIES; i++) await system.call("put", [`/tree/d${i % 5}/f${i}`, new TextEncoder().encode(`file ${i}\n`.repeat(200 + i * 7))])
  await system.call("sh", ["clear >/dev/null; seq 1 3 | sort | cat | head -n 1 | wc -l; find / -name x; rm -f x; mkdir -p x; rm -r x; cp /tree/d0/f0 y; rm y; files append y x 1; rm y"])
  const before = countsOf(system.kernel)

  const note = ({ held, undone, overMs: over, goneMs: gone }: Burial): void => {
    counts.held += Number(held)
    counts.undone += Number(undone > 0)
    counts.finished += Number(undone < 0)
    overMs.push(over)
    goneMs.push(gone)
  }
  const kill = async (): Promise<void> => {
    const numbers = Array.from(system.remotes.keys()).filter((number) => number !== HOME)
    const number = numbers[Math.floor(Math.random() * numbers.length)]
    if (number === undefined) return
    const stuck = inside > 0 && (await isStuck(system, number, inside))
    counts.inside += Number(stuck)
    // Whoever marks a Worker needs the lock, which this one may hold for ever.
    const marked = inside === 0 && Math.random() < mark
    counts.kills++
    counts.marked += Number(marked)
    // If the page stands still from here on, nobody can ask it any more. The test shows the last of these lines.
    console.log(`kill ${counts.kills}, Worker ${number}${marked ? " after it was told" : ""}: ${stateOf(system)}`)
    const began = performance.now()
    note(await system.kill(number, marked))
    console.log(`kill ${counts.kills} took ${(performance.now() - began).toFixed(1)} ms`)
    for (const wrong of await auditLive(system.kernel)) failures.push(`after kill ${counts.kills}: ${wrong}`)
    // The page may have started one for somebody who needed it.
    if (!system.remotes.has(number)) await system.start(number)
  }
  const killing = (async () => {
    while (performance.now() < end && failures.length === 0) {
      await sleep(Math.random() * restMs)
      await kill()
    }
  })()
  const shell = async (first: number): Promise<void> => {
    for (let i = first; performance.now() < end && failures.length === 0; i++) {
      const [script, out, status = 0] = work[i % work.length]!
      const got = await Promise.race([system.call<Result>("sh", [script]), sleep(HANG_MS)])
      if (!got) return void failures.push(`hang in ${script}`, [await Promise.race([system.call("describe", []), sleep(1000)])].concat(whoWaits(system.kernel)).join("\n"))
      counts.scripts++
      if (got.status === notBegun) return void failures.push(`did not begin ${script}: ${got.err}`)
      if (got.out === out && got.status === status) counts.right++
      else counts.hit++
    }
  }
  await Promise.all(Array.from({ length: side }, (_, i) => shell(i)).concat(killing))
  for (let i = 0; i < 200 && countsOf(system.kernel).processes > before.processes; i++) await sleep(10)
  // What a killed command left behind goes, and with it the last open files.
  const last = await Promise.race([system.call<Result>("sh", ["rm -r /work/*; ls /work; clear >/dev/null; echo ok"]), sleep(HANG_MS)])
  if (!last || last.out !== "ok\n") failures.push(`afterwards: ${JSON.stringify(last)}`)
  await sleep(50)
  const after = countsOf(system.kernel)
  if (JSON.stringify(after) !== JSON.stringify(before)) failures.push(`left behind ${JSON.stringify(after)}, before ${JSON.stringify(before)}`)
  failures.push(...(await auditSystem(system)))
  const store = await system.kernel.mutex.whenTaken(() => {
    system.kernel.take()
    try {
      return checkHeld(system.files)
    } finally {
      system.kernel.mutex.drop()
    }
  }, 1000)
  failures.push(...(store ?? ["the lock stays taken"]))
  const at = (list: number[], share: number): number => Number((list.toSorted((a, b) => a - b)[Math.floor(list.length * share)] ?? NaN).toFixed(2))
  return { ...counts, overMs: [at(overMs, 0.5), at(overMs, 0.95), at(overMs, 1 - 1e-9)], goneMs: [at(goneMs, 0.5), at(goneMs, 0.95), at(goneMs, 1 - 1e-9)], failures: failures.slice(0, 12) }
}
