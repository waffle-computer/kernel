/**
 * Workers that are added when programs compute side by side. All of them share one thread here, so this checks who runs
 * what, and not how fast. Usage: bun adding.ts
 */
import { rewriteInterruptsOwned } from "../../packages/waffle/interrupt/rewriter-internal.ts"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { pathToFileURL } from "node:url"
import { auditFiles } from "./audit.ts"
import { boot } from "./check.ts"
import { companionOf, compile } from "./compile.ts"
import { computedMs } from "./computed.ts"
import { sh } from "./driver.ts"
import { Files } from "./files.ts"
import { Spread } from "./host.ts"
import { Kernel } from "./kernel/kernel.ts"
import { G, HOME } from "./kernel/layout.ts"
import { WAFFLIFY } from "./places.ts"
import type { Compiled } from "./program.ts"
import { SuspendHost } from "./suspend-host.ts"

const LOOP = "i=0; while [ $i -lt 150000 ]; do i=$((i+1)); done"
const LOOPS = (count: number): string => `for j in ${Array.from({ length: count }, (_, j) => j).join(" ")}; do (${LOOP}; echo $i) & done; wait`
const LINES = (count: number): string => "150000\n".repeat(count)
/** So long that no stage of a short pipeline needs a whole one, unless a test takes it away. */
const SHORT_TURN_MS = 200
const results: Record<string, boolean> = {}
// A turn is as long as on a computer that has nothing else to do, but for what a test takes away.
let lostMs = 0
performance.now = () => computedMs() + lostMs
const synthesize = await loadWafflifyCompanion(pathToFileURL(WAFFLIFY))

/** The first Worker, and what the page does: start others when it is asked. */
async function start({ limit, warm = 1, comes = true, sliceMs }: { limit: number; warm?: number; comes?: boolean; sliceMs?: number }) {
  const known: Compiled[] = []
  const hosts: SuspendHost[] = []
  const share = (compiled: Compiled): void => {
    known.push(compiled)
    for (const host of hosts) host.learn(compiled)
  }
  const spread = Spread.BUSY
  const home = await boot(undefined, { spread, share, sliceMs })
  const { kernel } = home
  hosts.push(home)
  const add = (): void => {
    const { memory, at } = kernel
    const other = new Kernel(memory, at, hosts.length)
    const host = new SuspendHost(other, new Files(memory, at, hosts.length + 1), home.image, {
      spread, share, sliceMs, askTurn: (turn) => void setImmediate(turn), diagnostic: (text) => process.stderr.write(text),
      compile: (id, source, checked) => compile(id, source, { admitter: async () => rewriteInterruptsOwned }, checked),
      companion: async (source) => WebAssembly.compile(companionOf(source, (from) => synthesize(from).bytes)),
    })
    for (const compiled of known) host.learn(compiled)
    hosts.push(host)
    kernel.room = limit - hosts.length
    host.open()
  }
  kernel.room = limit - 1
  while (hosts.length < warm) add()
  let asked = 0
  const page = setInterval(() => {
    const now = kernel.words[G.Demand]!
    if (now === asked) return
    asked = now
    if (comes) for (let i = Math.min(limit - hosts.length, kernel.missingWorkers(0)); i > 0; i--) add()
  }, 1)
  // Programs that every Worker knows from the start.
  await sh(home, "clear >/dev/null; seq 1 2 | cat")
  const run = async (script: string, right: string): Promise<boolean> => {
    const got = await sh(home, script)
    const wrong = kernel.audit().concat(auditFiles(kernel, home.files))
    if (got.out === right && got.status === 0 && wrong.length === 0) return true
    console.log("WRONG", script, JSON.stringify(got), wrong)
    return false
  }
  const stop = (): void => {
    clearInterval(page)
    for (const host of hosts) host.stop()
  }
  return { home, hosts, kernel, run, stop, asked: () => kernel.words[G.Demand]! }
}
const taken = (hosts: readonly SuspendHost[]): string => hosts.map(({ counters }) => counters.taken).join()

{
  // A command is short when it takes less than a slice, and on a machine with much to do that can take long.
  const { hosts, run, stop, asked } = await start({ limit: 4, sliceMs: 5000 })
  const right = await run("clear >/dev/null & seq 1 2 | cat; wait; for j in 1 2 3; do clear >/dev/null & done; wait", "1\n2\n")
  results["short commands in the background add no Worker"] = right && hosts.length === 1 && asked() === 0
  stop()
}
{
  // Without the Worker that it asks for, everything has to run in the first one.
  const { home, run, stop, asked } = await start({ limit: 4, comes: false })
  const right = await run(`(${LOOP}) & for j in 1 2 3 4 5; do seq 1 1; done; kill $!; wait`, "1\n".repeat(5))
  // On a busy computer one may use up its turn before it has become the command, and then it queues. Without the rule all five do.
  results["a command beside a program in the background waits for no Worker"] = right && home.counters.taken < 3 && home.counters.starved === 0
  // One that queues for a whole slice is a reason to ask again.
  results["but one is asked for, so that a longer one can have it"] = asked() >= 1 && asked() <= 1 + home.counters.taken
  stop()
}
{
  const { hosts, run, stop, asked } = await start({ limit: 4 })
  const right = await run(`(${LOOP}; echo $i) & wait`, "150000\n")
  results["not when the shell only waits for that program"] = right && hosts.length === 1 && asked() === 0
  stop()
}
{
  const { hosts, run, stop } = await start({ limit: 4 })
  const right = await run(`(${LOOP}) & (${LOOP}) & i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; seq 1 1; wait`, "1\n")
  results["a program finds a Worker with nothing to do beside others in the background"] = right && /^[01],1,1(,0)?$/.test(taken(hosts))
  console.log("beside two:", taken(hosts))
  stop()
}
{
  const { hosts, run, stop } = await start({ limit: 8 })
  const right = await run(LOOPS(4), LINES(4))
  console.log("four loops:", taken(hosts), hosts.map(({ counters: { takenMostMs } }) => takenMostMs).join())
  // On a busy computer the shell needs longer than a slice to start them all, and then one more Worker is kept ready. A loop that
  // had to wait may also come back to the first one, which has nothing to do by then.
  results["four loops get a Worker each and no more than a spare one is added"] = right && /^[01],1,1,1(,0)?$/.test(taken(hosts))
  results["and the same ones the next time"] = (await run(LOOPS(4), LINES(4))) && hosts.length <= 5
  stop()
}
{
  const { hosts, run, stop } = await start({ limit: 2 })
  results["six loops on two Workers are shared evenly"] = (await run(LOOPS(6), LINES(6))) && taken(hosts).split(",").every((count) => count === "2" || count === "3")
  console.log("six loops on two:", taken(hosts))
  stop()
}
{
  // Something takes the first turn away from one short stage, as a collection of garbage does.
  const { hosts, home, run, stop } = await start({ limit: 4, warm: 2, sliceMs: SHORT_TURN_MS })
  const { tick } = home
  let from = ""
  const hit = new Set<number>()
  home.tick = (p) => {
    const answer = tick.call(home, p)
    if (p.image?.program.name !== from || hit.has(p.pid)) return answer
    hit.add(p.pid)
    lostMs += SHORT_TURN_MS
    return tick.call(home, p)
  }
  for (const name of ["cat", "seq"]) {
    from = name
    const moved = home.counters.moved + home.counters.sent
    const right = await run("i=0; while [ $i -lt 20 ]; do seq 1 1 | cat | cat | wc -c; i=$((i+1)); done", "2\n".repeat(20))
    results[`a stage of ${name} that loses its first turn sends no other one away`] = right && home.counters.moved + home.counters.sent === moved
  }
  results["and that happened often enough"] = hit.size > 40
  console.log("lost turns:", hit.size, taken(hosts))
  stop()
}
{
  const { hosts, run, stop } = await start({ limit: 4 })
  const right = await run(`(${LOOP}; echo $i >&2) | (${LOOP}; echo $i >&2) | (${LOOP}; echo $i)`, "150000\n")
  results["stages that compute for long get a Worker each"] = right && taken(hosts).split(",").filter((count) => count !== "0").length >= 2
  console.log("computing stages:", taken(hosts))
  stop()
}
{
  const { home, run, stop, asked } = await start({ limit: 4, comes: false })
  const right = await run(LOOPS(4), LINES(4))
  results["programs share a Worker when no other one comes"] = right && asked() > 0 && home.counters.taken > 0 && home.kernel.queued === 0
  stop()
}
{
  const { run, stop } = await start({ limit: 1 })
  results["and when there may be only one"] = await run(LOOPS(3), LINES(3))
  stop()
}
{
  const { home, run, stop } = await start({ limit: 4, comes: false })
  results["a process is ended while it waits for a Worker"] = await run(`(${LOOP}; echo $i) & (${LOOP}; echo no) & kill -9 $!; wait $!; echo $?; wait`, "137\n150000\n") || (await run(`(${LOOP}; echo $i) & (${LOOP}; echo no) & kill -9 $!; wait; echo ended`, "150000\nended\n"))
  results["and is not in the queue afterwards"] = home.kernel.queued === 0
  stop()
}
{
  const { hosts, run, stop } = await start({ limit: 4 })
  const right = await run(`ulimit -c 7; (${LOOP}) & (ulimit -c; ${LOOP}) & wait`, "7\n")
  // A Worker more may be kept ready here too.
  results["a process keeps its limits in another Worker"] = right && /^[01],1(,0)?$/.test(taken(hosts))
  console.log("with limits:", taken(hosts))
  stop()
}
{
  const { hosts, run, stop } = await start({ limit: 2, warm: 2 })
  // The loop keeps the first Worker, so the shell goes to the second one.
  const right = await run(`(${LOOP}) & ${LOOP}; wait; for j in 1 2 3 4; do clear >/dev/null; done; echo $i`, "150000\n")
  // On a busy computer one of the short commands may use up a slice too, and then the other Worker takes one.
  const [first, second] = hosts.map(({ counters }) => counters)
  results["a shell that had to leave the first Worker comes back"] = right && first!.taken > 0 && second!.taken > 0 && first!.forks > second!.forks
  console.log("came back:", taken(hosts), hosts.map(({ counters }) => counters.forks).join())
  stop()
}
{
  const { hosts, kernel, run, stop } = await start({ limit: 2, warm: 2 })
  const isIdle = kernel.restingSince(1) >= 0
  const stamp = kernel.restingSince(1)
  results["a Worker rests only while it has no process"] = isIdle && !kernel.retire(1, stamp + 1) && kernel.retire(1, stamp) && kernel.restingSince(1) < 0
  results["one that is told to go gets nothing any more"] = (await run(LOOPS(2), LINES(2))) && hosts[1]!.counters.taken === 0
  console.log("told to go:", taken(hosts))
  stop()
  void HOME
}
console.log(JSON.stringify(results, null, 1))
process.exit(Object.values(results).every(Boolean) ? 0 : 1)
