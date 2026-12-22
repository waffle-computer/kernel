/**
 * One page that works for a long time: does it get slower or bigger? One line per round goes to OUT.
 * Usage: bun long-run.ts ENGINE new|main WAY OUT.jsonl commands COUNT | mixed SECONDS
 */
import { appendFile } from "node:fs/promises"
import { loadavg } from "node:os"
import type { Engine } from "../home/browsers.ts"
import { browserPss } from "../home/scoreboard/board/lib/memory.ts"
import { type BootOptions, type Ran, Storage } from "./machine.ts"
import { openSite, type System } from "./site.ts"
import { ALL, type Work } from "./works.ts"

const WAYS: Readonly<Record<string, BootOptions>> = {
  memory: { storage: Storage.MEMORY },
  opfs: { storage: Storage.OPFS },
  "busy-opfs": { storage: Storage.OPFS, workers: 4, spread: "busy" },
}
const LIMIT_MS = 120_000
const ROUNDS_EACH = 50
const COMMANDS_EACH = 10
/** Ten programs each time around, as people type them. */
const COMMANDS: Work = {
  id: "commands",
  shell: "dash",
  script: `i=0; while [ $i -lt ${ROUNDS_EACH} ]; do clear >/dev/null; cat /dev/null; echo $i | wc -c >/dev/null; seq 1 10 | sort -r >/dev/null; mkdir d$i; : >d$i/f; ls d$i >/dev/null; rm -rf d$i; sh -c :; head -n 1 /data/long.sh >/dev/null; x=$(echo $i); i=$((i+1)); done; echo $x`,
}
const COMMANDS_RIGHT = `${ROUNDS_EACH - 1}\n`
const MIXED = ["long-script", "make", "untar", "copy-tree", "read-tree", "rm-tree", "substitute-bash", "jobs-60", "tr-uniq", "sort-lines", "append-dash", "big-file", "bash-starts", "diff"]
const [engine, system, way, out, kind, amount] = process.argv.slice(2) as [Engine, System, string, string, "commands" | "mixed", string]
const answers = (await Bun.file(`${import.meta.dir}/works-expected.json`).json()) as Record<string, string>
answers[COMMANDS.id] = COMMANDS_RIGHT

const works = kind === "commands" ? [COMMANDS] : MIXED.map((id) => ALL().find((work) => work.id === id)!)
const site = await openSite(engine, system)
await site.call("boot", WAYS[way])
await site.call("works")
const started = performance.now()
let commands = 0
let round = 0
let wrong = 0
const enough = (): boolean => (kind === "commands" ? commands >= Number(amount) : performance.now() - started >= Number(amount) * 1000)

async function once({ id, shell, script, before = "" }: Work): Promise<[string, number]> {
  const [got] = await site.call<[Ran]>("times", script, shell, 1, before, LIMIT_MS)
  if (got.out === answers[id]) return [id, Number(got.ms.toFixed(1))]
  wrong++
  console.log(engine, system, "WRONG", id, "in round", round, JSON.stringify(got).slice(0, 1500))
  return [id, -1]
}
while (!enough() && wrong < 5) {
  const ms: Record<string, number> = {}
  for (const work of works) {
    const [id, took] = await once(work)
    ms[id] = took
  }
  commands += kind === "commands" ? ROUNDS_EACH * COMMANDS_EACH : 0
  const { bytes, processes } = browserPss()
  const state = await site.call("state")
  await appendFile(out, `${JSON.stringify({ engine, version: site.version, system, way, kind, round, commands, seconds: Math.round((performance.now() - started) / 1000), ms, mib: Math.round(bytes / 2 ** 20), processes, state, load: loadavg()[0] })}\n`)
  round++
}
console.log(engine, system, way, kind, `${round} rounds, ${commands} commands, ${wrong} wrong`, JSON.stringify(await site.call("state")).slice(0, 600))
await site.close()
process.exit(wrong)
