/**
 * Which functions of a program are on its stack when it forks, script by script. One script gets one kernel after the other.
 * Usage: bun fork-stacks.ts scripts|git|cases|works|typing OUT_DIRECTORY [WORD]. It writes the numbers of the functions as `PROGRAM.txt`, and prints one
 * line for each script: which programs forked, how often, and with how many functions that no earlier script had.
 * `git` needs a kernel with threads.
 */
import { mkdir, readdir } from "node:fs/promises"
import { walkArena } from "../../packages/waffle/interrupt/arena-walk.ts"
import { extractRewindMap, type RewindMap } from "../../packages/waffle/interrupt/rewind-map.ts"
import { boot } from "../combined/check.ts"
import { ENV, run, sh, type Terminal } from "../combined/driver.ts"
import type { Image } from "../combined/program.ts"
import { CASES } from "./cases.ts"
import { FORK_SCRIPTS, GIT_SCRIPTS, TYPED } from "./fork-scripts.ts"
import { DATA_FROM } from "./site.ts"
import { WORKS } from "./works.ts"

const LIMIT_MS = 15_000
const WORK_LIMIT_MS = 60_000
/** From one typed line to the next. */
const TYPING_MS = 250
const EXECUTABLE = 0o755
const [part, out, word = ""] = process.argv.slice(2) as [string, string, string?]
const STAND_INS = `${import.meta.dir}/stand-ins`
const SHELLS = ["dash", "bash"]
await mkdir(out, { recursive: true })

const maps = new Map<string, RewindMap>()
/** What was on the stack in all scripts until now, by program. */
const seen = new Map<string, Set<number>>()
/** How many functions each fork had, and how many forks each program made, in the current script. */
let forks = new Map<string, { count: number; fresh: number }>()

type Host = Awaited<ReturnType<typeof boot>>
/** The one step of a host that this looks into. */
type Lending = { lend(image: Image): void }

function note(host: Host, image: Image): void {
  const { name, id } = image.program
  const map = maps.get(name) ?? extractRewindMap(host.image.bytesOf(id).slice())
  maps.set(name, map)
  const { lazyOrdinals } = walkArena(new Uint8Array(image.place.guest.view.buffer), image.exports.__wafflify_arena!() >>> 0, map)
  const known = seen.get(name) ?? new Set()
  seen.set(name, known)
  const row = forks.get(name) ?? { count: 0, fresh: 0 }
  forks.set(name, row)
  row.count++
  for (const ordinal of lazyOrdinals) {
    if (!known.has(ordinal)) row.fresh++
    known.add(ordinal)
  }
}
async function start(): Promise<Host> {
  const host = await boot(undefined, { diagnostic: () => undefined })
  const lending = host as unknown as Lending
  const lend = lending.lend.bind(host)
  lending.lend = (image) => {
    note(host, image)
    lend(image)
  }
  return host
}
let host = await start()
async function look(kind: string, shell: string, script: string): Promise<void> {
  forks = new Map()
  const got = await Promise.race([sh(host, script, { argv: [`/usr/bin/${shell}`, "-c", script] }), Bun.sleep(LIMIT_MS)])
  if (kind !== "case") console.log(`${kind}\t${shell}\t${script.replaceAll("\n", "\\n").slice(-110)}\t${grown()}\t${got ? got.status : "hangs"}`)
  if (!got || kind === "case") host = await start()
}

/** The programs that forked in this script, how often, and how many of the functions on their stacks were new. */
const grown = (): string => Array.from(forks, ([name, { count, fresh }]) => `${name} ${count} (+${fresh})`).join(", ") || "no fork"
async function furnish(): Promise<void> {
  const { files } = host
  for (const name of await readdir(STAND_INS)) files.put(`/usr/bin/${name}`, await Bun.file(`${STAND_INS}/${name}`).bytes(), EXECUTABLE)
  for (const name of await readdir(DATA_FROM)) files.put(`/data/${name}`, await Bun.file(`${DATA_FROM}/${name}`).bytes())
}
async function work(): Promise<void> {
  await furnish()
  for (const { id, shell, before = ":", script, python } of WORKS) {
    if (python || !id.includes(word)) continue
    forks = new Map()
    await sh(host, `cd /; rm -rf /work /tmp; mkdir /work /tmp; cd /work; ${before}`)
    const got = await Promise.race([sh(host, script, { argv: [`/usr/bin/${shell}`, "-c", script] }), Bun.sleep(WORK_LIMIT_MS)])
    console.log(`work\t${shell}\t${id}\t${grown()}\t${got ? got.status : "hangs"}`)
    if (!got) return
  }
}
/** Lines typed at a shell's prompt, one after the other, whatever it answers. */
async function type(shell: string, lines: readonly string[]): Promise<void> {
  const bytes = new TextEncoder()
  let typing: Promise<void> | undefined
  const talk = async (terminal: Terminal): Promise<void> => {
    for (const line of lines) {
      await Bun.sleep(TYPING_MS)
      forks = new Map()
      terminal.type(bytes.encode(line))
      await Bun.sleep(TYPING_MS)
      console.log(`typed\t${shell}\t${JSON.stringify(line)}\t${grown()}`)
    }
  }
  const nothing = (): void => {}
  const exit = run(host, {
    argv: [`/usr/bin/${shell}`, "-i"], env: { ...ENV, PS1: "@> " }, cwd: "/work", stdout: nothing, stderr: nothing,
    terminal: { rows: 24, columns: 80, onReady: (terminal) => void (typing = talk(terminal)) },
  })
  const got = await Promise.race([exit, Bun.sleep(LIMIT_MS)])
  await typing
  console.log(`typed\t${shell}\tall\t${got ? got.code : "hangs"}`)
}

/** Each part can run in a process of its own. */
const PARTS: Readonly<Record<string, () => Promise<void>>> = {
  async scripts() {
    for (const shell of SHELLS) for (const { script, bash } of FORK_SCRIPTS) if ((!bash || shell === "bash") && script.includes(word)) await look("shell", shell, script)
  },
  async git() {
    for (const script of GIT_SCRIPTS) if (script.includes(word)) await look("git", "dash", script)
  },
  async cases() {
    for (const shell of SHELLS) for (const { script, bash } of CASES) if ((!bash || shell === "bash") && script.includes(word)) await look("case", shell, script)
  },
  works: work,
  async typing() {
    for (const shell of SHELLS) await type(shell, TYPED[shell]!)
  },
}
await PARTS[part]!()
console.log(`${part}:`, Array.from(seen, ([name, all]) => `${name} ${all.size}`).join(", "))
for (const [name, all] of seen) await Bun.write(`${out}/${name}.txt`, `${Array.from(all).toSorted((a, b) => a - b).join("\n")}\n`)
process.exit(0)
