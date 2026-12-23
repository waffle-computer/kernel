/**
 * What a change of the core's Rust costs: the calls that programs make most, each timed in two builds by turns, in one process. The
 * builds are directories as `build-kernel.ts` makes them, for the same tables.
 * `bun packages/waffle/tests/kernel/core/two-builds.ts BEFORE AFTER [ROUNDS]`
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Signal, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import type { BytesOf } from "../../../kernel/core/load.ts"
import { makeWorld, stopClock } from "../world.ts"
import { Core } from "./builds.ts"
import { BUFFER, Program } from "./program.ts"
import { chooseCore } from "./version.ts"

const KIB = 1024
const FILE_BYTES = 256 * KIB
const CACHE_PAGES = 1024
/** One round of one thing. Long enough for the clock of every engine. */
const ROUND_MS = 10
const AT_ONCE = 32
const DEEP = "/open/one/two/three/four"
const BLOCK = 0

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
  const program = new Program(h)
  mustBeDone("pipe", program.pipe())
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
  const core = kernel.core as unknown as RustCore
  const { slot } = h.task
  return {
    stat: () => must("stat", h.stat("/open/file")),
    "stat, five names": () => must("stat", h.stat(`${DEEP}/file`)),
    "open and close": () => mustBeDone("close", five.close(h.open("/open/file"))),
    "dup and close": () => mustBeDone("close", five.close(five.dup(file, 20, 0))),
    "signal mask": () => must("mask", Number(h.mask(BLOCK, 1n << BigInt(Signal.HUP)))),
    "read 64 bytes of a file": readFile(64),
    "read 4 KiB of a file": readFile(4 * KIB),
    "pipe, 1 byte there and back": throughPipe(1),
    "pipe, 4 KiB there and back": throughPipe(4 * KIB),
    "fork, exit and wait": () => {
      const child = core.fork(slot)
      must("fork", child)
      if (!core.end(child!, 0)) throw new Error("the end is not made in Rust")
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

/** A table of both. The builds take turns, and who begins changes. */
export async function twoBuilds(builds: readonly [BytesOf, BytesOf], rounds: number): Promise<string> {
  stopClock()
  const sides: { things: Readonly<Record<string, Once>>; seen: Map<string, number[]> }[] = []
  for (const bytesOf of builds) {
    await chooseCore(Core.RUST, bytesOf)
    sides.push({ things: thingsOf(), seen: new Map() })
  }
  const names = Object.keys(sides[0]!.things)
  for (let round = 0; round < rounds; round++) {
    for (const name of names) {
      for (const { things, seen } of round % 2 === 0 ? sides : sides.toReversed()) {
        const all = seen.get(name) ?? []
        all.push(timed(things[name]!))
        seen.set(name, all)
      }
    }
  }
  const lines = names.map((name) => {
    const [before, after] = sides.map(({ seen }) => median(seen.get(name)!)) as [number, number]
    return `| ${name} | ${before.toFixed(0)} | ${after.toFixed(0)} | ${(after / before).toFixed(3)} |`
  })
  return ["| ns | before | after | after by before |", "| --- | ---: | ---: | ---: |"].concat(lines).join("\n")
}
if (import.meta.main) {
  const [before, after, rounds = "31"] = process.argv.slice(2)
  if (!before || !after) throw new Error("two directories, please: BEFORE AFTER [ROUNDS]")
  const from = (directory: string): BytesOf => async (path) => Bun.file(`${directory}/${path}`).bytes()
  console.log(await twoBuilds([from(before), from(after)], Number(rounds)))
  process.exit(0)
}
