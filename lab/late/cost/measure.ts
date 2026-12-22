/**
 * What `open` and `stat` cost in several versions, alone and in the middle of a command, and what `cp -r` takes.
 * Usage: bun measure.ts ENGINE OUT.jsonl PART SECONDS NAME=DIRECTORY... where `freeze.sh` made the directories. LATE_BOOT gives
 * boot options. Name one version twice: how much the two differ is what the run cannot tell apart.
 *
 * All sides are open at once, each in a page of its own, and take turns. None comes twice in a row and each comes
 * after every other one, because the first command after another side's is slower. All are closed and opened
 * again LAUNCHES times, because one start of a browser can be a few percent faster than the next for as long as it lives.
 * Every sample is a line of OUT.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, type Lab, openLab } from "../../combined/browsers.ts"
import type { Result } from "../../combined/driver.ts"
import type { Again, Seen } from "./repeat.ts"

const [engine, out, part, seconds, ...named] = process.argv.slice(2) as [Engine, string, string, string, ...string[]]
interface Side { readonly name: string; readonly commit: string; readonly lab: Lab }

const COPIED = 200
const HANG_MS = 60_000
const LAUNCHES = 6
let launch = 0
const loop = (body: string, turns: number): string => `i=0; while [ $i -lt ${turns} ]; do ${body}; i=$((i+1)); done; echo $i`
const boot = JSON.parse(process.env.LATE_BOOT ?? "{}") as { host?: object }
/** NVIDIA's driver crashed with several of WebKit's browsers open. These pages draw nothing, so Mesa may. */
if (engine === "webkit") Object.assign(process.env, { __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json", LIBGL_ALWAYS_SOFTWARE: "1" })

const note = (sample: object): void => appendFileSync(out, `${JSON.stringify({ engine, part, launch, load: loadavg()[0], ...sample })}\n`)
async function sh({ name, lab }: Side, text: string, printed: string): Promise<number> {
  const got = await Promise.race([lab.call<Result>("sh", text), Bun.sleep(HANG_MS)])
  if (!got) throw new Error(`HANG of ${name} in ${text}`)
  if (got.out !== printed || got.err || got.status !== 0) throw new Error(`${name}: ${text}: ${JSON.stringify(got).slice(0, 400)}`)
  return got.ms
}
const copy = (side: Side): Promise<number> => sh(side, "cp -r /tmp/many /tmp/copy", "")
const removeCopy = (side: Side): Promise<number> => sh(side, "ls /tmp/copy | wc -l; cat /tmp/copy/* | wc -c; rm -r /tmp/copy", `${COPIED}\n${COPIED * 6}\n`)

/** The order of the sides in a round: 0 1 3 2, then 1 2 0 3 and so on, and the same shape for other numbers of sides. */
function orderOf<T>(sides: readonly T[], round: number): T[] {
  const zigzag = sides.map((_, i) => (i % 2 ? (i + 1) / 2 : sides.length - i / 2) % sides.length)
  return zigzag.map((place) => sides[(place + round) % sides.length]!)
}
/** A share of the time for this launch. */
async function turns(sides: readonly Side[], step: (side: Side, round: number) => Promise<void>): Promise<void> {
  const end = performance.now() + (Number(seconds) * 1000) / LAUNCHES
  for (let round = 0; performance.now() < end || round < sides.length; round++) for (const side of orderOf(sides, round)) await step(side, round)
}
async function open(argument: string, repeat?: string): Promise<Side> {
  const [name, directory] = argument.split("=") as [string, string]
  const lab = await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs`, own: { page: "", guests: ["core.wasm"] } })
  const side = { name, lab, commit: (await Bun.file(`${directory}/commit.txt`).text()).trim() }
  await lab.call("boot", { ...boot, host: { spread: "none", ...boot.host, repeat } })
  await lab.call("preload", ["dash", "cat", "wc", "cp", "rm", "ls", "core"])
  await sh(side, `mkdir /tmp/many /tmp/none; ${loop("echo hello >/tmp/many/$i", COPIED)}`, `${COPIED}\n`)
  for (let i = 0; i < 4; i++) {
    await copy(side)
    await removeCopy(side)
  }
  return side
}
async function openAll(repeat?: string): Promise<Side[]> {
  const sides: Side[] = []
  for (const argument of orderOf(named, launch)) sides.push(await open(argument, repeat))
  return sides
}
async function repeatBytes(): Promise<string> {
  const made = Bun.spawn(["mise", "x", "wasm-tools@1.264.0", "--", "wasm-tools", "parse", `${import.meta.dir}/repeat.wat`], { stdout: "pipe" })
  const bytes = await new Response(made.stdout).bytes()
  if ((await made.exited) !== 0) throw new Error("wasm-tools failed")
  return bytes.toBase64()
}

/** How often each call is made again. The slope between the first and the last is the answer. */
const POINTS = [1, 129, 1025] as const
const KINDS = ["open", "stat"] as const
const parts: Readonly<Record<string, () => Promise<readonly Side[]>>> = {
  /** One call after the other from a C program. */
  async hot() {
    const sides = await openAll()
    await turns(sides, async (side) => {
      const { out: text, status } = await side.lab.call<Result>("sh", "core cost 5000 4")
      if (status !== 0) throw new Error(`${side.name}: ${text}`)
      for (const line of text.trim().split("\n").slice(0, -1)) {
        const [call, ...taken] = line.split(" ")
        for (const ns of taken.slice(1)) note({ side: side.name, case: call, value: Number(ns) })
      }
    })
    return sides
  },
  /** What the calls cost in the middle of `cp -r`: the slope of its time over how often each is made again. */
  async inside() {
    const sides = await openAll(await repeatBytes())
    /** Nanoseconds for each of the program's own calls, by how often it was made again. */
    async function timesOf(side: Side, kind: (typeof KINDS)[number], points: readonly number[]): Promise<Map<number, number>> {
      const times = new Map<number, number>()
      for (const again of points) {
        await side.lab.call("again", { [kind]: again } satisfies Again)
        await side.lab.call("seen")
        const ms = await copy(side)
        const seen = await side.lab.call<Seen>("seen")
        await side.lab.call("again", {})
        await removeCopy(side)
        times.set(again, (ms * 1e6) / seen[kind])
      }
      return times
    }
    await turns(sides, async (side, round) => {
      for (const kind of KINDS) {
        const times = await timesOf(side, kind, round % 4 < 2 ? POINTS : POINTS.toReversed())
        const slope = (to: number): number => (times.get(to)! - times.get(POINTS[0])!) / (to - POINTS[0])
        note({ side: side.name, case: `${kind} in cp -r`, value: slope(POINTS[2]), few: slope(POINTS[1]) })
      }
    })
    return sides
  },
  /** The whole command, with nothing between the program and the kernel. */
  async whole() {
    const sides = await openAll()
    await turns(sides, async (side) => {
      for (let i = 0; i < 3; i++) {
        note({ side: side.name, case: "cp -r of 200 files", value: (await copy(side)) * 1e6 })
        await removeCopy(side)
        note({ side: side.name, case: "cp of no files", value: (await sh(side, "cp -r /tmp/none /tmp/copy", "")) * 1e6 })
        await sh(side, "rm -r /tmp/copy", "")
      }
    })
    return sides
  },
}

let bad = 0
try {
  for (; launch < LAUNCHES; launch++) {
    const sides = await parts[part]!()
    note({ versions: sides.toSorted((a, b) => named.findIndex((one) => one.startsWith(`${a.name}=`)) - named.findIndex((one) => one.startsWith(`${b.name}=`))).map(({ name, commit, lab }) => [name, commit, lab.version]), boot, at: new Date().toISOString() })
    await Promise.race([Promise.all(sides.map(({ lab }) => lab.close())), Bun.sleep(5000)])
  }
} catch (error) {
  bad = 1
  console.log(engine, part, "FAILED", String(error).slice(0, 3000))
}
process.exit(bad)
