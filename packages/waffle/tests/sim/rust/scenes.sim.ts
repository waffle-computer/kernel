/** Whichever core makes it, a run begins with the same memory. This goes with the core in TypeScript. */
import { expect, test } from "bun:test"
import { aloneOf, buildSuite, caseOf, loadCode, outsiderOf } from "../engine.ts"
import { clearPipeDefaults } from "../../kernel/compared-tables.ts"
import { AT, TABLES_BYTES } from "../lock/tables.ts"
import { nameOf } from "../parts/names.ts"
import { forkSignals } from "../parts/fork-signals/suite.ts"
import { socket } from "../parts/socket/suite.ts"
import { HANG_MS } from "../seed-tests.ts"
import type { WasmAlone } from "../threads.ts"
import { SUFFIX } from "./suffix.ts"
import { rustSuites } from "./suites.ts"

const PLANS = 40
/** Nobody reads the log of a change that counts, and the cores write other things into it. */
const LOG = "undo"
/** The words that differ, without the number of their row. */
const DIFFERENT: Readonly<Record<string, readonly string[]>> = {
  "lock-turns-in-rust": [],
  // Of a process and an open file that are gone. Whoever takes such a row next writes these words anew.
  "lock-lives-in-rust": ["handle DIR_AT", "handle upper half of POSITION", "process Exit", LOG],
  "mask-in-rust": [LOG],
  // Only Rust counts the turns of a memory, for mapped files. Nobody maps one here.
  "families-in-rust": ["memory Turn", LOG],
  "fast-calls-in-rust": [],
  "pipe-in-rust": [],
  "fifo-in-rust": [LOG],
  "kept-files-in-rust": [],
  "epoll-in-rust": [LOG],
  // Of files that are open. Only Rust notes by which name.
  "file-locks-in-rust": ["handle DIR_AT", LOG],
  // Only Rust notes it. Nobody asks for it here.
  "terminal-in-rust": ["terminal Mode", LOG],
}
const withoutRow = (name: string): string => name.replace(/ \d+/, "")

/** No other core is told of sockets here, or gives a child the signals of its group. */
const ONLY_IN_RUST: readonly string[] = [socket, forkSignals].map(({ name }) => name + SUFFIX)
/** Those of a volume have other programs, which begin without such a scene. */
const suites = rustSuites.flatMap((suite) =>
  "program" in suite && !ONLY_IN_RUST.includes(suite.name) ? [suite] : [],
)
test.each(suites.map((suite) => [suite.name, suite] as const))(
  "the runs of %s begin as those on the other core do",
  async (name, suite) => {
    const { code, added, wasm } = await buildSuite(suite)
    const subject = outsiderOf(await loadCode(code.text), added)
    const others = subject.sizes.slice(1).map((size) => new SharedArrayBuffer(size))
    /** The tables, and not what the module has behind them. */
    const begun = (first: SharedArrayBuffer, plan: unknown, alone?: WasmAlone): Int32Array => {
      const memories = [first].concat(others)
      for (const memory of memories) new Uint8Array(memory).fill(0)
      subject.setUp!(memories, plan, alone)
      return new Int32Array(first, 0, TABLES_BYTES / Int32Array.BYTES_PER_ELEMENT)
    }
    const alone = aloneOf(wasm!)
    const inRust = alone.memory.buffer as ArrayBufferLike as SharedArrayBuffer
    const inTypeScript = new SharedArrayBuffer(TABLES_BYTES)
    const names = new Set<string>()
    for (let seed = 0; seed < PLANS; seed++) {
      const { plan } = caseOf(suite, BigInt(seed))
      const [right, seen] = [begun(inTypeScript, plan), begun(inRust, plan, alone)]
      // Only Rust sets the initial mode and times of anonymous pipes.
      clearPipeDefaults({ kernel: seen, at: AT })
      for (const [word, value] of right.entries())
        if (value !== seen[word]) names.add(withoutRow(nameOf(word)))
    }
    expect(Array.from(names).toSorted()).toEqual(DIFFERENT[name]!.toSorted())
  },
  HANG_MS,
)
