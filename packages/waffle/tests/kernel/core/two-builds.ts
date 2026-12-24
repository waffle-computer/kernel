/**
 * What a change of the core's Rust costs: the calls that programs make most, each timed in two builds by turns. The builds are
 * directories as `build-kernel.ts` makes them, for the same tables. `typescript` in the place of one is the core in TypeScript.
 * `bun packages/waffle/tests/kernel/core/two-builds.ts BEFORE AFTER [PAIRS]`
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock, Signal, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { Ioctl } from "../../../kernel/core-ts/terminals/kernel/termios.ts"
import { PtyFlag } from "../../../kernel/core-ts/terminals/terminal-calls.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import type { BytesOf } from "../../../kernel/core/load.ts"
import { makeWorld, stopClock } from "../world.ts"
import { Core } from "./builds.ts"
import { BUFFER, Program } from "./program.ts"
import { chooseCore } from "./version.ts"
import "./with-terminals.ts"

const KIB = 1024
const FILE_BYTES = 256 * KIB
const CACHE_PAGES = 1024
/** One round of one thing. Long enough for the clock of every engine. */
const ROUND_MS = 10
const AT_ONCE = 32
const DEEP = "/open/one/two/three/four"
const BLOCK = 0
/** What is printed. The other calls of the program don't touch it. */
const TEXT = 128 * KIB
const TEXT_BYTES = 16 * KIB
const LINE = 80
const [NEW_LINE, A] = [10, 97] as const

type Once = () => void
const must = (what: string, got: number | undefined): void => {
  if (got === undefined || got < 0) throw new Error(`${what}: ${String(got)}`)
}
const mustBeDone = (what: string, got: number | undefined): void => {
  if (got !== 0) throw new Error(`${what}: ${String(got)}`)
}
/** Everything that is timed, by its name. */
function thingsOf(): Readonly<Record<string, Once>> {
  const h = new Hand(false).with(makeWorld(false, CACHE_PAGES))
  const { files, five, kernel } = h.world
  files.putNow("/open/file", new Uint8Array(FILE_BYTES).fill(7), 0o666)
  files.makeDirs(DEEP)
  files.putNow(`${DEEP}/file`, new Uint8Array(1), 0o666)
  const [program, waker] = [new Program(h), new Program(h)]
  mustBeDone("pipe", program.pipe())
  waker.list([BUFFER, 1])
  program.onPark = () => mustBeDone("write", waker.write(1))
  const file = h.open("/open/file")
  let at = 0
  const readFile = (size: number): Once => {
    return () => {
      if (at + size > FILE_BYTES) {
        mustBeDone("seek", program.seekTo(file, 0))
        at = 0
      }
      program.list([BUFFER, size])
      mustBeDone("read", program.read(file))
      at += size
    }
  }
  const throughPipe = (size: number): Once => {
    return () => {
      program.list([BUFFER, size])
      mustBeDone("write", program.write(1))
      mustBeDone("read", program.read(0))
    }
  }
  const core = kernel.core as RustCore | undefined
  const { slot } = h.task
  const forkAndEnd = (): void => {
    if (!core) return void kernel.end(kernel.fork(slot), 0)
    const child = core.fork(slot)
    must("fork", child)
    if (!core.end(child!, 0)) throw new Error("the end is not made in Rust")
  }
  const typist = new Program(h)
  const [master, slave] = program.terminal(PtyFlag.NOCTTY)
  /** Lines of 80 signs, which take one byte more each on their way. */
  const throughTerminal = (size: number): Once => {
    return () => {
      program.list([TEXT, size])
      mustBeDone("print", program.write(slave))
      typist.list([BUFFER, size * 2])
      mustBeDone("look", typist.read(master))
    }
  }
  for (let sign = 0; sign < TEXT_BYTES; sign++)
    program.bytes[TEXT + sign] = sign % LINE === LINE - 1 ? NEW_LINE : A
  return {
    stat: () => must("stat", h.stat("/open/file")),
    "stat, five names": () => must("stat", h.stat(`${DEEP}/file`)),
    "open and close": () => mustBeDone("close", five.close(h.open("/open/file"))),
    "dup and close": () => mustBeDone("close", five.close(five.dup(file, 20, 0))),
    "signal mask": () => must("mask", Number(h.mask(BLOCK, 1n << BigInt(Signal.URG)))),
    "read 64 bytes of a file": readFile(64),
    "read 4 KiB of a file": readFile(4 * KIB),
    "pipe, 1 byte there and back": throughPipe(1),
    "pipe, 4 KiB there and back": throughPipe(4 * KIB),
    "terminal, 80 bytes printed and seen": throughTerminal(LINE),
    "terminal, 16 KiB printed and seen": throughTerminal(TEXT_BYTES),
    "terminal, a line typed, seen and read": () => {
      mustBeDone("type", typist.writeText(master, "echo\r"))
      typist.list([BUFFER, KIB])
      mustBeDone("look", typist.read(master))
      program.list([BUFFER, KIB])
      mustBeDone("read", program.read(slave))
    },
    "terminal, its settings": () => mustBeDone("ioctl", program.ioctl(slave, Ioctl.TCGETS)),
    // Without what an engine needs to put a program aside.
    "pipe, a read that waits and is woken": () => {
      program.list([BUFFER, 1])
      mustBeDone("read", program.read(0))
    },
    "sleep for no time": () => mustBeDone("sleep", program.sleep(Clock.MONOTONIC, 0, true)),
    "fork, exit and wait": () => {
      forkAndEnd()
      mustBeDone("wait", program.waitid(WaitId.ALL, 0, WaitOption.EXITED))
    },
  }
}
/** Nanoseconds for each time. */
function timed(once: Once): number {
  let times = 0
  const start = performance.now()
  let now = start
  while (now - start < ROUND_MS) {
    for (let i = 0; i < AT_ONCE; i++) once()
    times += AT_ONCE
    now = performance.now()
  }
  return ((now - start) * 1e6) / times
}
const median = (all: readonly number[]): number => all.toSorted((a, b) => a - b)[all.length >> 1]!

/** What one build takes, in nanoseconds, by the name of the thing: its fastest round, because other work of the machine only adds. */
async function timesOf(core: Core, bytesOf: BytesOf, rounds: number): Promise<Times> {
  stopClock()
  await chooseCore(core, bytesOf)
  const things = Object.entries(thingsOf())
  const seen = new Map(things.map(([name]) => [name, [] as number[]]))
  for (let round = 0; round < rounds; round++)
    for (const [name, once] of things) seen.get(name)!.push(timed(once))
  return Object.fromEntries(Array.from(seen, ([name, all]) => [name, Math.min(...all)]))
}
type Times = Readonly<Record<string, number>>
const ROUNDS = 15
/** Whoever comes second in a process finds code that the first one has shaped, and is up to a quarter slower. So each gets its own. */
async function inItsOwnProcess(directory: string): Promise<Times> {
  const child = Bun.spawn([process.execPath, import.meta.path, ONE, directory], {
    stderr: "inherit",
  })
  const said = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) throw new Error(`${directory}: ${said}`)
  return JSON.parse(said) as Times
}
const ONE = "--one"
const quarter = (all: readonly number[], of: number): number =>
  all.toSorted((a, b) => a - b)[Math.floor((all.length * of) / 4)]!

/** A table of both, in processes by turns. Who begins changes. */
async function twoBuilds(before: string, after: string, pairs: number): Promise<string> {
  const all: (readonly [Times, Times])[] = []
  for (let pair = 0; pair < pairs; pair++) {
    if (pair % 2 === 0) {
      const first = await inItsOwnProcess(before)
      all.push([first, await inItsOwnProcess(after)])
      continue
    }
    const first = await inItsOwnProcess(after)
    all.push([await inItsOwnProcess(before), first])
  }
  const lines = Object.keys(all[0]![0]).map((name) => {
    const ratios = all.map(([old, now]) => now[name]! / old[name]!)
    const times = [0, 1].map((side) => median(all.map((pair) => pair[side]![name]!)).toFixed(0))
    const [low, middle, high] = [1, 2, 3].map((of) => quarter(ratios, of).toFixed(3))
    return `| ${name} | ${times.join(" | ")} | ${middle} | ${low} to ${high} |`
  })
  return [
    "| ns | before | after | after by before | half of all pairs |",
    "| --- | ---: | ---: | ---: | ---: |",
  ]
    .concat(lines)
    .join("\n")
}
const [first, second, third = "20"] = process.argv.slice(2)
if (!first || !second) throw new Error("two directories, please: BEFORE AFTER [PAIRS]")
if (first === ONE) {
  const core = second === Core.TYPESCRIPT ? second : Core.RUST
  const times = await timesOf(core, async (path) => Bun.file(`${second}/${path}`).bytes(), ROUNDS)
  console.log(JSON.stringify(times))
} else console.log(await twoBuilds(first, second, Number(third)))
process.exit(0)
