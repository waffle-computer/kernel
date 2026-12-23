/**
 * How long a `read` and a `write` take by their size, from a file and through a pipe, in TypeScript and in Rust, one right after
 * the other. In a process: `bun lab/core-rust/long-process.ts`, in an engine: `bun lab/core-rust/long-browser.ts ENGINE`.
 */
import { BUFFER, Program } from "../../packages/waffle/tests/kernel/core/program.ts"
import { Hand } from "../combined/core/cases.ts"
import type { PartResult } from "../combined/core/parts.ts"
import { answering, makeWorld } from "../combined/core/world.ts"

export const LONG_PART = "long 1"
const KIB = 1024
const SIZES = [1, 4, 16, 64].map((size) => size * KIB)
const FILE_BYTES = 512 * KIB
const CACHE_PAGES = 1024
const ROUNDS = 15
/** One round of one thing. Long enough for the clock of every engine. */
const ROUND_MS = 12
const FIRST = 0

type Once = () => void
/** What is timed, by its name and size. */
function sideOf(): Readonly<Record<string, Once>> {
  const h = new Hand(false).with(makeWorld(false, CACHE_PAGES))
  h.world.files.putNow("/open/long", new Uint8Array(FILE_BYTES).fill(7), 0o666)
  const program = new Program(h, 4)
  program.pipe()
  const fd = h.open("/open/long")
  const { seekTo } = program
  const must = (what: string, got: number | undefined): void => {
    if (got !== 0) throw new Error(`${what}: ${String(got)}`)
  }
  const things = SIZES.flatMap((size): (readonly [string, Once])[] => {
    const name = `${size / KIB} KiB`
    let at = 0
    const file = (): void => {
      if (at + size > FILE_BYTES) {
        must("seek", seekTo(fd, FIRST))
        at = 0
      }
      program.list([BUFFER, size])
      must("read", program.read(fd))
      at += size
    }
    const pipe = (): void => {
      program.list([BUFFER, size])
      must("write", program.write(1))
      must("read", program.read(0))
    }
    // Each size begins where the one before has left the file, so it goes to the start first.
    return [[`file ${name}`, Object.assign(file, { begin: () => { must("seek", seekTo(fd, FIRST)); at = 0 } })], [`pipe, there and back, ${name}`, pipe]]
  })
  return Object.fromEntries(things)
}
/** Microseconds for each time. */
function timed(once: Once): number {
  ;(once as { begin?: () => void }).begin?.()
  let times = 0
  const start = performance.now()
  let now = start
  while (now - start < ROUND_MS) {
    for (let i = 0; i < 64; i++) once()
    times += 64
    now = performance.now()
  }
  return ((now - start) * 1000) / times
}
const median = (all: readonly number[]): number => all.toSorted((a, b) => a - b)[all.length >> 1]!

export async function long(choose: () => Promise<void>): Promise<PartResult> {
  const before = { ...answering }
  const typescript = sideOf()
  await choose()
  if (answering.five === before.five) throw new Error("this needs the core in Rust")
  const rust = sideOf()
  const names = Object.keys(typescript)
  const seen = new Map(names.map((name) => [name, { typescript: [] as number[], rust: [] as number[] }]))
  for (let round = 0; round < ROUNDS; round++) {
    for (const name of names) {
      const sides = [["typescript", typescript], ["rust", rust]] as const
      for (const [side, things] of round % 2 === 0 ? sides : sides.toReversed()) seen.get(name)![side].push(timed(things[name]!))
    }
  }
  const lines = names.map((name) => {
    const { typescript: a, rust: b } = seen.get(name)!
    return `| ${name} | ${median(a).toFixed(2)} | ${median(b).toFixed(2)} | ${(median(b) / median(a)).toFixed(2)} |`
  })
  return { text: ["", "| µs | TypeScript | Rust | Rust by TypeScript |", "| --- | ---: | ---: | ---: |", ...lines].join("\n"), bad: [] }
}
