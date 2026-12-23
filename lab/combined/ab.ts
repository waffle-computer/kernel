/**
 * Several versions of the prototype in one engine, taking turns, so that they meet the same load. Every output is checked.
 * Usage: bun ab.ts ENGINE OUT.jsonl SECONDS NAME=DIRECTORY... where `freeze.ts` has built each directory. All versions run
 * in the same browser with the same settings. AB_CASES names some of the cases, AB_BOOT gives boot options, AB_BOOTS gives
 * some versions their own, by name, and a version that AB_PLAYWRIGHT names keeps the settings of Playwright's Firefox. The
 * last cases need the page of `terminals` and its programs, see `freeze.ts`, and run only when AB_CASES names them. A side
 * called `typescript` or `rust` takes that core.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { Core } from "../../packages/waffle/kernel/core/core.ts"
import { type Engine, type Lab, openLab } from "./browsers.ts"
import { ADDED_GUESTS } from "./places.ts"
import { PROMPT } from "../terminals/talk.ts"

const [engine, out, seconds, ...named] = process.argv.slice(2) as [Engine, string, string, ...string[]]
interface Result { readonly out: string; readonly err: string; readonly ms: number }
interface Side { readonly name: string; readonly lab: Lab; readonly commit: string; readonly samples: Map<string, number[]>; readonly moves: Map<string, number[]> }

const CORES: ReadonlySet<string> = new Set(["typescript", Core.RUST])
/** Prompts without a rest, before anything counts. */
const WARMING = 150
const LOOP_SAMPLES = 3
const REST_MS = 150
const HANG_MS = 20_000
const COPIED = 200
const COPIES = 4
const FILES = 200
const GIT_RUNS = 4
const KEYS = 20
const LARGE_FORKS = 20
const BESIDE_RUNS = 5
const LONG_LOOP = 20_000
const LONG_FILE = 10_000_000
const LONG_LIST = 50_000
/** As long as the cases at a prompt let the machine rest. A computer that saves power needs some time to be fast again. */
const LONG_REST_MS = 600
const FORKS_REPORTED = 100
/** Longer than the keys take. */
const BUSY_MS = 2500
/** Name, the body of a shell loop, what one turn prints and how many turns make a sample. The empty loop is taken off. */
const LOOPS = [
  ["clear", "clear >/dev/null", "", 150],
  ["cat /dev/null", "cat /dev/null", "", 150],
  ["( : )", "( : )", "", 100],
  ["$(clear)", "x=$(clear)", "", 60],
  ["four stages", "echo hello | cat | cat | wc -c", "6\n", 20],
] as const
const looped = async (side: Side, [, body, printed, turns]: (typeof LOOPS)[number]): Promise<number[]> => {
  const samples: number[] = []
  for (let i = 0; i < LOOP_SAMPLES; i++) {
    const empty = await script(side, loop(":", turns), `${turns}\n`)
    const full = await script(side, loop(body, turns), `${printed.repeat(turns)}${turns}\n`)
    samples.push((full - empty) / turns)
  }
  return samples
}
const cases: Readonly<Record<string, (side: Side) => Promise<readonly number[]>>> = {
  ...Object.fromEntries(LOOPS.map((one) => [one[0], (side: Side) => looped(side, one)])),
  "clear at a prompt": async ({ lab }) => (await lab.call<number[]>("prompts", "clear", 4, REST_MS)).slice(1),
  "four stages at a prompt": async ({ lab }) => (await lab.call<number[]>("prompts", "echo hello | cat | cat | wc -c", 3, REST_MS)).slice(1),
  "cp -r of 200 files": async (side) => {
    const samples: number[] = []
    for (let i = 0; i < COPIES; i++) {
      samples.push(await script(side, "cp -r /tmp/many /tmp/copy", ""))
      await script(side, "ls /tmp/copy | wc -l; cat /tmp/copy/* | wc -c; rm -r /tmp/copy", `${COPIED}\n${COPIED * 6}\n`)
    }
    return samples
  },
  "a file of 12 MB": async (side) => {
    const samples: number[] = []
    for (let i = 0; i < COPIES; i++) {
      samples.push(await script(side, "head -c 12000000 /dev/zero >/tmp/large", ""))
      await script(side, "wc -c </tmp/large; rm /tmp/large", "12000000\n")
    }
    return samples
  },
}
const GIT = "git init -q --template= && git config user.name b && git config user.email b@example.com && git add . && git commit -q -m init && git status --short >../o && git log -1 --oneline >../o1"
const BESIDE: typeof cases = {
  "four loops side by side": async (side) => [await script(side, `for j in 1 2 3 4; do (${loop(":", LONG_LOOP)}) & done; wait`, `${LONG_LOOP}\n`.repeat(4))],
  "four sha256sum side by side": async (side) => [await script(side, `for j in 1 2 3 4; do head -c ${LONG_FILE} /dev/zero | sha256sum | wc -l & done; wait`, "1\n".repeat(4))],
  "a pipeline that computes": async (side) => [await script(side, `seq 1 ${LONG_LIST} | sort -rn | wc -l`, `${LONG_LIST}\n`)],
  "four stages after a rest": async (side) => {
    await Bun.sleep(LONG_REST_MS)
    return looped(side, LOOPS.find(([name]) => name === "four stages")!)
  },
  // With the start of the job and its end, which take a fraction of a millisecond.
  "clear beside a busy program": async (side) => {
    const samples: number[] = []
    for (let i = 0; i < BESIDE_RUNS; i++) samples.push(await script(side, "(while :; do :; done) >/dev/null 2>&1 & clear >/dev/null; kill $!; echo done", "done\n"))
    return samples
  },
  "git, init to log": async (side) => {
    if (!side.samples.has(TREE)) await tree(side)
    const samples: number[] = []
    for (let i = 0; i < GIT_RUNS; i++) samples.push(await script(side, `cd /work/tree; rm -rf .git; ${GIT}; wc -l </work/o1`, "1\n"))
    // Workers that had nothing to do for 10 s are gone, so the first run after the turns of the others may have to start some.
    return samples.slice(1)
  },
  // The text takes the shell above 16 MB. Each turn starts a new shell, and its first two forks don't count.
  "100 forks of a shell with 16 MB": async (side) => {
    const large = "y=0123456789abcdef; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do y=$y$y; done; x=$(:); x=$(:)"
    const empty = await script(side, `${large}; echo \${#y}`, "16777216\n")
    const full = await script(side, `${large}; i=0; while [ $i -lt ${LARGE_FORKS} ]; do x=$(:); i=$((i+1)); done; echo \${#y}`, "16777216\n")
    return [((full - empty) / LARGE_FORKS) * FORKS_REPORTED]
  },
  "a key beside a busy program": async ({ lab }) => {
    const load = `/usr/bin/term spin ${BUSY_MS} & wait`
    const { echo } = await lab.call<{ echo: number[] }>("keys", { argv: ["/usr/bin/dash", "-i"], ready: PROMPT, shows: "$", keys: KEYS, load })
    return echo
  },
}
const TREE = "the files are there"
async function tree(side: Side): Promise<void> {
  const line = `${"some text that a file could have ".repeat(12)}\n`
  for (let i = 0; i < FILES; i++) await side.lab.call("put", `/work/tree/d${i % 10}/file${i}.txt`, Array.from(new TextEncoder().encode(`${i}\n${line.repeat(1 + (i % 9))}`)))
  side.samples.set(TREE, [])
}
const loop = (body: string, turns: number): string => `i=0; while [ $i -lt ${turns} ]; do ${body}; i=$((i+1)); done; echo $i`
const quantile = (list: readonly number[], share: number): number => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))]!

const wanted = process.env.AB_CASES?.split(";") ?? Object.keys(cases)
const all = { ...cases, ...BESIDE }
const boots = JSON.parse(process.env.AB_BOOTS ?? "{}") as Readonly<Record<string, object>>
const bootOf = (name: string): object => boots[name] ?? JSON.parse(process.env.AB_BOOT ?? `{"host":{"spread":"none"}}`)

async function script({ name, lab }: Side, text: string, printed: string): Promise<number> {
  const got = await Promise.race([lab.call<Result>("sh", text), Bun.sleep(HANG_MS)])
  if (!got) throw new Error(`HANG of ${name} in ${text}\n${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)])}`)
  if (got.out !== printed || got.err) throw new Error(`${name}: ${text}: ${JSON.stringify(got).slice(0, 400)}`)
  return got.ms
}
/** How many programs have gone on in another Worker. */
async function moves({ lab }: Side): Promise<number> {
  const { sent, moved } = await lab.call<{ sent: number; moved: number }>("counters")
  return sent + moved
}
async function open(argument: string): Promise<Side> {
  const [name, directory] = argument.split("=") as [string, string]
  // The launcher reads it for each browser.
  process.env.LAB_FIREFOX = process.env.AB_PLAYWRIGHT === name ? "playwright" : ""
  const lab = await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs` })
  // Without the lab's test programs, which older versions lack.
  await lab.call("boot", { guests: ADDED_GUESTS, core: CORES.has(name) ? name : undefined, ...bootOf(name) })
  await lab.call("preload", ["dash", "clear", "cat", "wc", "echo", "cp", "rm", "ls", "head"])
  const side = { name, lab, commit: (await Bun.file(`${directory}/commit.txt`).text()).trim(), samples: new Map<string, number[]>(), moves: new Map<string, number[]>() }
  await script(side, `mkdir /tmp/many; i=0; while [ $i -lt ${COPIED} ]; do echo hello >/tmp/many/$i; i=$((i+1)); done; echo $i`, `${COPIED}\n`)
  for (const name of wanted) if (!name.endsWith("prompt")) await all[name]!(side)
  await lab.call("prompts", "clear", WARMING, -1)
  await lab.call("prompts", "echo hello | cat | cat | wc -c", WARMING, -1)
  return side
}

const sides: Side[] = []
let bad = 0
try {
  for (const argument of named) sides.push(await open(argument))
  const loads: number[] = []
  const end = performance.now() + Number(seconds) * 1000
  for (let round = 0; performance.now() < end; round++) {
    loads.push(loadavg()[0]!)
    for (const side of round % 2 ? sides : sides.toReversed()) {
      for (const name of wanted) {
        const before = await moves(side)
        const ms = await all[name]!(side)
        side.moves.set(name, (side.moves.get(name) ?? []).concat((await moves(side)) - before))
        side.samples.set(name, (side.samples.get(name) ?? []).concat(ms))
      }
    }
  }
  const [first] = sides
  for (const { name, lab, commit, samples, moves } of sides)
    appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), engine, version: lab.version, side: name, commit, boot: bootOf(name), load: loads, disk: await lab.call("disk"), workers: await lab.call("workers"), counters: await lab.call("counters"), memories: await lab.call("memories").catch(String), moves: Object.fromEntries(moves), cases: Object.fromEntries(samples) })}\n`)
  console.log(engine, first!.lab.version, `load ${Math.min(...loads).toFixed(1)} to ${Math.max(...loads).toFixed(1)}`)
  for (const name of wanted) {
    const shown = sides.map((side) => {
      const list = side.samples.get(name)!
      const median = quantile(list, 0.5)
      const share = side === first ? "" : ` (${((median / quantile(first!.samples.get(name)!, 0.5) - 1) * 100).toFixed(0)}%)`
      return `${side.name} ${median.toFixed(3)}${share}, p95 ${quantile(list, 0.95).toFixed(3)}, fastest ${Math.min(...list).toFixed(3)}, n ${list.length}`
    })
    console.log(engine.padEnd(9), name.padEnd(24), shown.join(" | "))
  }
} catch (error) {
  bad = 1
  console.log(engine, "FAILED", String(error).slice(0, 3000))
}
await Promise.race([Promise.all(sides.map(({ lab }) => lab.close())), Bun.sleep(5000)])
process.exit(bad)
