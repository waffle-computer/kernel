/**
 * Kills the whole browser while programs write and sync, and checks the volume afterwards: every record that a program
 * said was synced is there and whole. Usage: bun crash.ts ENGINE SECONDS [WAY]
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium", seconds = "60", way = "one"] = process.argv.slice(2) as [Engine, string?, string?]
const WAYS: Readonly<Record<string, object>> = {
  one: { host: { spread: "none" } },
  park: { workers: 24, warm: 6, wait: "park", host: { spread: "none" } },
}
const PROGRAMS = 3
const HANG_MS = 40_000
/** Three programs write numbered records of 4 KiB and sync after each, and another one changes names all the time. */
const WRITE = `for p in a b c; do files record rec$p 100000 >said$p & done; while :; do cp -r /tree t; rm -r t; done`
const lab = await openLab(engine)
let bad = 0
const end = performance.now() + Number(seconds) * 1000
const mark = (started: number): number => Math.round(performance.now() - started)
let done = 0
const boot = (): Promise<number> => lab.call("boot", { volume: "crash", checkpointAt: 3 << 20, ...WAYS[way] })
try {
  await boot()
  await lab.call("sh", "mkdir -p /tree; i=0; while [ $i -lt 20 ]; do echo $i >/tree/$i; i=$((i+1)); done; sync")
  for (let round = 0; performance.now() < end; round++) {
    const started = performance.now()
    await lab.call("begin", WRITE)
    await Bun.sleep(400 + Math.random() * 800)
    // What the programs had been told by then. Their own answers go through the store too, so read them now.
    const said = await Promise.race([lab.call<{ out: string }>("sh", "for p in a b c; do files said said$p; done"), Bun.sleep(HANG_MS)])
    if (!said) throw new Error(`HANG ${await Promise.race([lab.call("describe"), Bun.sleep(1000)])}`)
    const promised = said.out.trim().split("\n").map(Number)
    const killed = await lab.crash()
    const againMs = mark(started)
    const mountMs = await boot()
    const found = await lab.call<{ out: string }>("sh", "for p in a b c; do files verify rec$p; done")
    const kept = found.out.trim().split("\n").map(Number)
    const wrong = kept.length !== PROGRAMS || kept.some((count, i) => !(count >= promised[i]!))
    if (wrong) bad++
    done++
    console.log(engine, way, wrong ? "WRONG" : "kept", JSON.stringify({ round, promised, kept: wrong ? found.out : kept, killed, againMs, mountMs: Math.round(mountMs), roundMs: mark(started) }))
    await lab.call("sh", "rm -rf /work/*; sync")
  }
} catch (error) {
  bad++
  console.log(engine, way, "FAILED", String(error).slice(0, 2000))
}
console.log(engine, lab.version, way, bad ? "WRONG" : "ok", `${done} browsers killed`)
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(bad)
