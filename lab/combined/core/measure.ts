/**
 * The versions of the five calls against each other, in one engine. `MEASURE.md` in the reports says what counts.
 * Usage: bun measure.ts ENGINE OUT.jsonl PART SECONDS NEW_DIRECTORY PROTOTYPE_DIRECTORY
 * The directories are what `freeze.ts` made. Every sample is a line of OUT, and `measure-table.ts` makes tables of them.
 * All sides are open at once, each in a page of its own, and take turns in changing order.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import type { Engine, Lab } from "../browsers.ts"
import type { Result } from "../driver.ts"
import { AGAIN, type Again, type Seen } from "./repeat.ts"

const [engine, out, part, seconds, now, before] = process.argv.slice(2) as [Engine, string, string, string, string, string]
interface Side { readonly name: string; readonly lab: Lab; readonly boot: object }

/** `ts2` is the same as `ts`: how much the two differ is what this run cannot tell apart. */
const SIDES: Readonly<Record<string, { readonly directory: string; readonly core?: string; readonly five?: string; readonly plain?: boolean }>> = {
  prototype: { directory: before },
  shared: { directory: now, five: "general" },
  ts: { directory: now, five: "ts" },
  rust: { directory: now, core: "rust" },
  ts2: { directory: now, five: "ts" },
  /** The tables in a `SharedArrayBuffer` that is no Wasm memory. */
  "ts-plain": { directory: now, five: "ts", plain: true },
}
/** `LAB_SIDES` names others, also versions that are only being tried. */
const own = process.env.LAB_SIDES?.split(",")
const FEW = own ?? ["ts", "rust", "ts2"]
const COPIED = 200
const HANG_MS = 30_000
const REST_MS = 150
const loop = (body: string, turns: number): string => `i=0; while [ $i -lt ${turns} ]; do ${body}; i=$((i+1)); done; echo $i`
const COPY = "cp -r /tmp/many /tmp/copy"

/** With several of WebKit's browsers open, NVIDIA's driver crashed in the thread that draws. These pages draw nothing, so Mesa may. */
if (engine === "webkit") Object.assign(process.env, { __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json", LIBGL_ALWAYS_SOFTWARE: "1" })

const note = (sample: object): void => appendFileSync(out, `${JSON.stringify({ engine, part, load: loadavg()[0], ...sample })}\n`)
async function sh({ name, lab }: Side, text: string, printed: string): Promise<number> {
  const got = await Promise.race([lab.call<Result>("sh", text), Bun.sleep(HANG_MS)])
  if (!got) throw new Error(`HANG of ${name} in ${text}\n${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)])}`)
  if (got.out !== printed || got.err || got.status !== 0) throw new Error(`${name}: ${text}: ${JSON.stringify(got).slice(0, 400)}`)
  return got.ms
}

/** What a sample runs, how many commands that is, and the milliseconds. */
interface Case { readonly commands: number; run(side: Side): Promise<number>; after?(side: Side): Promise<unknown> }
const CLEARS = 100
const cases: Readonly<Record<string, Case>> = {
  "clear in a loop": { commands: CLEARS, run: (side) => sh(side, loop("clear >/dev/null", CLEARS), `${CLEARS}\n`) },
  "clear at a rested prompt": { commands: 1, run: async ({ lab }) => (await lab.call<number[]>("prompts", "clear", 1, REST_MS))[0]! },
  "cp -r of 200 files": {
    commands: 1, run: (side) => sh(side, COPY, ""),
    after: (side) => sh(side, "ls /tmp/copy | wc -l; cat /tmp/copy/* | wc -c; rm -r /tmp/copy", `${COPIED}\n${COPIED * 6}\n`),
  },
}
/** Every side in turn, and each round the other way round. */
async function turns(sides: readonly Side[], step: (side: Side, round: number) => Promise<void>): Promise<void> {
  const end = performance.now() + Number(seconds) * 1000
  for (let round = 0; performance.now() < end || round < 2; round++) for (const side of round % 2 ? sides : sides.toReversed()) await step(side, round)
}

/** `LAB_REPEAT` is the finished module, for a machine that has no `wasm-tools`. */
async function repeatBytes(): Promise<string> {
  if (process.env.LAB_REPEAT) return (await Bun.file(process.env.LAB_REPEAT).bytes()).toBase64()
  const made = Bun.spawn(["mise", "x", "wasm-tools@1.264.0", "--", "wasm-tools", "parse", `${import.meta.dir}/repeat.wat`], { stdout: "pipe" })
  const bytes = await new Response(made.stdout).bytes()
  if ((await made.exited) !== 0) throw new Error("wasm-tools failed")
  return bytes.toBase64()
}
async function open(name: string, repeat?: string): Promise<Side> {
  const { directory, core, five, plain }: (typeof SIDES)[string] = SIDES[name] ?? { directory: now, five: name }
  // The module of each directory reads these once, as it loads.
  Object.assign(process.env, { LAB_DIST: `${directory}/dist`, LAB_PROGRAMS: `${directory}/programs` })
  const { openLab } = (await import(`${directory}/lab/combined/browsers.ts`)) as typeof import("../browsers.ts")
  return { name, lab: await openLab(engine), boot: { core, plain, guests: ["core"], host: { spread: "none", five, repeat } } }
}
/** One after the other, because each reads the environment. */
async function openAll(names: readonly string[], repeat?: string): Promise<Side[]> {
  const sides: Side[] = []
  for (const name of names) sides.push(await open(name, repeat))
  return sides
}
async function furnish(side: Side): Promise<void> {
  await side.lab.call("boot", side.boot)
  await side.lab.call("preload", ["dash", "clear", "cat", "wc", "cp", "rm", "ls", "core"])
  await sh(side, `mkdir /tmp/many; ${loop("echo hello >/tmp/many/$i", COPIED)}`, `${COPIED}\n`)
}
async function warm(side: Side): Promise<void> {
  for (let i = 0; i < 3; i++) {
    for (const { run, after } of Object.values(cases)) {
      await run(side)
      await after?.(side)
    }
  }
  await side.lab.call("prompts", "clear", 100, -1)
}

/** How often each call is made again. The slope between the first and the last is the answer, that between the first two its check. */
const POINTS = [1, 129, 1025] as const
/** The sum of all calls is measured in every round, each kind alone only in one of so many. */
const KINDS_EVERY = 3
const parts: Readonly<Record<string, () => Promise<readonly Side[]>>> = {
  /** One call after the other from a C program. */
  async hot() {
    const sides = await openAll(own ?? Object.keys(SIDES))
    for (const side of sides) await furnish(side)
    await turns(sides, async (side) => {
      const { out: text, status } = await side.lab.call<Result>("sh", "core cost 5000 4")
      if (status !== 0) throw new Error(`${side.name}: ${text}`)
      for (const line of text.trim().split("\n").slice(0, -1)) {
        const [call, ...taken] = line.split(" ")
        for (const ns of taken.slice(1)) note({ side: side.name, case: call, ns: Number(ns) })
      }
    })
    return sides
  },
  /** What the calls cost in the middle of a command. */
  async inside() {
    const repeat = await repeatBytes()
    const sides = await openAll(own ?? ["prototype"].concat(FEW), repeat)
    for (const side of sides) {
      await furnish(side)
      await side.lab.call("again", Object.fromEntries(AGAIN.map((name) => [name, POINTS[1]])))
      await warm(side)
    }
    const made = new Map<string, Seen>()
    const kinds: readonly (readonly [string, readonly (keyof Again)[]])[] = [["all", AGAIN], ...AGAIN.map((name) => [name, [name]] as const)]
    await turns(sides, async (side, round) => {
      for (const [what, { commands, run, after }] of Object.entries(cases)) {
        // At a prompt every sample needs a rest, so only the sum of all calls is measured there.
        const isSumOnly = (commands === 1 && !after) || round % KINDS_EVERY !== KINDS_EVERY - 1
        for (const [kind, names] of isSumOnly ? kinds.slice(0, 1) : kinds) {
          // A command that never makes this call says nothing about it.
          if (kind !== "all" && made.get(`${side.name} ${what}`)?.[names[0]!] === 0) continue
          for (const again of round % 4 < 2 ? POINTS : POINTS.toReversed()) {
            await side.lab.call("again", Object.fromEntries(names.map((name) => [name, again])))
            await side.lab.call("seen")
            const ms = await run(side)
            const seen = await side.lab.call<Seen>("seen")
            made.set(`${side.name} ${what}`, seen)
            await side.lab.call("again", {})
            await after?.(side)
            note({ side: side.name, case: what, kind, again, ms, commands, seen })
          }
        }
      }
    })
    return sides
  },
  /** Commands as people run them, with nothing between a program and the kernel. */
  async whole() {
    const sides = await openAll(own ?? Object.keys(SIDES).filter((name) => name !== "ts-plain"))
    for (const side of sides) {
      await furnish(side)
      await warm(side)
    }
    await turns(sides, async (side) => {
      for (const [what, { commands, run, after }] of Object.entries(cases)) {
        for (let i = 0; i < 2; i++) {
          note({ side: side.name, case: what, ms: (await run(side)) / commands })
          await after?.(side)
        }
      }
    })
    return sides
  },
  /** A fresh page each time: until it can run something, its first command, and the first calls of a program in a new Worker. */
  async cold() {
    const sides = await openAll(own ?? ["prototype"].concat(FEW))
    await turns(sides, async (side) => {
      await side.lab.reload()
      const started = performance.now()
      await side.lab.call("boot", side.boot)
      const boot = performance.now() - started
      const first = await sh(side, "clear >/dev/null", "")
      const second = await sh(side, "clear >/dev/null", "")
      note({ side: side.name, case: "boot", ms: boot })
      note({ side: side.name, case: "first clear", ms: first })
      note({ side: side.name, case: "second clear", ms: second })
      await side.lab.reload()
      await side.lab.call("boot", side.boot)
      const { out: text, status } = await side.lab.call<Result>("sh", "core first 3000")
      if (status !== 0) throw new Error(`${side.name}: ${text}`)
      const [some, all] = text.trim().split(" ").map(Number)
      note({ side: side.name, case: "first 300 calls in a Worker", ms: some })
      note({ side: side.name, case: "first 3000 calls in a Worker", ms: all })
    })
    return sides
  },
}

let bad = 0
try {
  const sides = await parts[part]!()
  note({ versions: sides.map(({ name, lab }) => [name, lab.version]), commits: await Promise.all([now, before].map((directory) => Bun.file(`${directory}/commit.txt`).text())), at: new Date().toISOString() })
  await Promise.race([Promise.all(sides.map(({ lab }) => lab.close())), Bun.sleep(5000)])
} catch (error) {
  bad = 1
  console.log(engine, part, "FAILED", String(error).slice(0, 3000))
}
process.exit(bad)
