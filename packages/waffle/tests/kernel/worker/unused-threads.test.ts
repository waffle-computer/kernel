/**
 * A program that is built for threads and starts none. The linker keeps the export `wasi_thread_start`, and drops the import
 * `wasi.thread-spawn` when nothing calls it. `println!("hello")` in Rust for `wasm32-wasip1-threads` is one, and so is C with a
 * `pthread_create` that nobody reaches.
 */
import { expect } from "bun:test"
import { I32, Op } from "../../../kernel/worker/wasm-code.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { sh } from "./driver.ts"
import { build, call, constant, type Import, type Signature } from "./module.ts"

const EXIT: Import = {
  module: "wasi_snapshot_preview1",
  name: "proc_exit",
  params: [I32],
  results: [],
}
const SPAWN: Import = { module: "wasi", name: "thread-spawn", params: [I32], results: [I32] }
const STATUS = 7
/** What a shell answers when the kernel takes a file for no program, and the shell can't read it as a script either. */
const NO_PROGRAM = 2
const ENTRY: Signature = { params: [I32, I32], results: [] }

interface Threads {
  /** How often it imports `wasi.thread-spawn`. */
  readonly spawns: number
  /** The type of `wasi_thread_start`, when that is exported. */
  readonly entry?: Signature
}
/** It always exits with the same status, and no thread ever begins. */
const program = ({ spawns, entry }: Threads): Uint8Array<ArrayBuffer> =>
  build({
    shared: true,
    imports: [EXIT].concat(Array.from({ length: spawns }, () => SPAWN)),
    functions: [
      { code: constant(STATUS).concat(call(0)), export: "_start" },
      {
        ...(entry ?? ENTRY),
        code: [Op.UNREACHABLE],
        ...(entry && { export: "wasi_thread_start" }),
      },
    ],
  })
const PROGRAMS: readonly (readonly [string, Threads, number])[] = [
  ["neither", { spawns: 0 }, STATUS],
  ["both", { spawns: 1, entry: ENTRY }, STATUS],
  ["only the entry for threads", { spawns: 0, entry: ENTRY }, STATUS],
  ["an entry of another type", { spawns: 0, entry: { params: [I32], results: [] } }, NO_PROGRAM],
  ["the import twice", { spawns: 2, entry: ENTRY }, NO_PROGRAM],
]

testReleased.each(PROGRAMS)(
  "a program for threads that starts none has %s",
  async (_, threads, status) => {
    const host = await bootReleased({ diagnostic: () => {} })
    const { root } = await sceneOf(host)
    root.mkdir("/work")
    root.put("/work/program", program(threads), 0o755)
    expect(await sh(host, "/work/program 2>/dev/null")).toMatchObject({ status, out: "" })
  },
)
