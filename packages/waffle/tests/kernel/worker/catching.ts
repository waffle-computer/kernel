/** Programs that catch whatever comes out of a call, and go on. */
import { Access, Open, rightsOfAccess } from "../../../kernel/abi/wire.ts"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP, I64, type Import, wide } from "./module.ts"

const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const imported = (module: string, name: string, ...params: readonly number[]): Import => ({
  module,
  name,
  params,
  results: [I32],
})
const OPEN = imported(WASI, "path_open", I32, I32, I32, I32, I32, I64, I64, I32, I32)
const CLOSE = imported(WASI, "fd_close", I32)
const WRITE = imported(WASI, "fd_write", I32, I32, I32, I32)
const READ = imported(WASI, "fd_read", I32, I32, I32, I32)
const DUP = imported(PROC, "dup", I32)
const MKDIR = imported(WASI, "path_create_directory", I32, I32, I32)
const RMDIR = imported(WASI, "path_remove_directory", I32, I32, I32)
const SPAWN = imported(PROC, "spawn", I32, I32)
const EXIT: Import = { module: WASI, name: "proc_exit", params: [I32], results: [] }

const CATCH_ALL = 2
/** What comes out of the code behind it goes to the end of the block around it. */
const CATCHES_ALL = [Op.TRY_TABLE, VOID, 1, CATCH_ALL, 0]
/** The ends of that code and of the block, in the loop. */
const AGAIN = [Op.BR, 2, Op.END, Op.END]
const ROOT = 3
const [STDIN, STDOUT] = [0, 1]
/** Where the program has a name, two lists of one piece, what a call answers, and the piece that it reads. */
const [NAME, LIST, READ_LIST, OUT, READ_PIECE] = [0, 16, 24, 32, 48]
const DEVICE = "dev/null"
export const FRESH = "work/caught"
const SECOND_NAME = 64
const PIECE = 128
const words = (...values: readonly number[]): Uint8Array =>
  new Uint8Array(Uint32Array.from(values).buffer)
const text = (value: string): Uint8Array => new TextEncoder().encode(value)
const ANSWER = constant(OUT).concat(0x28, 2, 0)

/** What a program does over and over. The first of its imports has the number 0. */
export interface Round {
  readonly imports: readonly Import[]
  readonly code: readonly number[]
}
const opening = (at: number, name: string, how: number, access: number): readonly number[] =>
  constant(ROOT).concat(
    constant(0),
    constant(at),
    constant(name.length),
    constant(how),
    wide(BigInt(rightsOfAccess(access))),
    wide(0n),
    constant(0),
    constant(OUT),
  )
const opens = opening(NAME, DEVICE, 0, Access.READ)
const makes = constant(ROOT).concat(constant(SECOND_NAME), constant(FRESH.length))
const REQUEST = 256
export const QUIET = "/work/quiet"
const START = `{"executable":"${QUIET}","argv":["quiet"],"env":{},"cwd":"/","exactDescriptors":true,"signalMask":"0","fileActions":[{"kind":"chdir","path":"/tmp"}]}`
/** Starts `QUIET`. Unlike the others, that is a call that can wait. */
export const STARTS: Round = {
  imports: [SPAWN],
  code: constant(REQUEST).concat(constant(START.length), call(0), DROP),
}
/** Starts `QUIET` over and over, without a word and without catching anything. */
export const startsForever = (): Uint8Array =>
  build({
    imports: STARTS.imports,
    functions: [{ export: "_start", code: [Op.LOOP, VOID].concat(STARTS.code, Op.BR, 0, Op.END) }],
    data: [{ at: REQUEST, bytes: text(START) }],
  })
/** Writes to its output, where another program may wait for it. */
export const WRITES: Round = {
  imports: [WRITE],
  code: constant(STDOUT).concat(constant(LIST), constant(1), constant(OUT), call(0), DROP),
}
/** Makes and removes a directory. */
export const MAKES: Round = {
  imports: [MKDIR, RMDIR],
  code: makes.concat(call(0), DROP, makes, call(1), DROP),
}
/** Empties the file `FRESH`. */
export const EMPTIES: Round = {
  imports: [OPEN, CLOSE],
  code: opening(SECOND_NAME, FRESH, Open.TRUNC, Access.WRITE).concat(
    call(0),
    DROP,
    ANSWER,
    call(1),
    DROP,
  ),
}
/** Calls that a test can cut off at each of their steps on every core. */
export const ROUNDS: Readonly<Record<string, Round>> = {
  "opens and closes": {
    imports: [OPEN, CLOSE],
    code: opens.concat(call(0), DROP, ANSWER, call(1), DROP),
  },
  duplicates: {
    imports: [DUP, CLOSE],
    code: constant(ROOT).concat(call(0), call(1), DROP),
  },
}
/** Those that only the core in Rust says each step of. */
export const ROUNDS_IN_RUST: Readonly<Record<string, Round>> = {
  "makes and removes a directory": MAKES,
  "starts programs": STARTS,
}
/** Ends at once and makes no call, so that nothing which goes wrong in one is its own. */
export const quiet = (): Uint8Array => build({ functions: [{ export: "_start", code: [] }] })
/** The status of a program that has caught something, when it does not go on for ever. */
export const CAUGHT = 77
/**
 * Says `ready` and waits for its input, or for the end of that. Then it makes the calls of a round until something comes out of
 * one. It catches that, and goes on without calls `forever`, or ends with `CAUGHT`.
 */
export function catching({ imports, code }: Round, forever: boolean): Uint8Array {
  const own = imports.length
  const onList = (fd: number, list: number, which: number): readonly number[] =>
    constant(fd).concat(constant(list), constant(1), constant(OUT), call(own + which), DROP)
  const says = onList(STDOUT, LIST, 0).concat(onList(STDIN, READ_LIST, 1))
  const rounds = [Op.LOOP, VOID, Op.BLOCK, VOID].concat(CATCHES_ALL, code, AGAIN)
  const after = forever ? [Op.LOOP, VOID, Op.BR, 0, Op.END] : constant(CAUGHT).concat(call(own + 2))
  return build({
    imports: imports.concat(WRITE, READ, EXIT),
    functions: [{ export: "_start", code: says.concat(rounds, after, Op.END) }],
    data: [
      { at: NAME, bytes: text(DEVICE) },
      { at: LIST, bytes: words(PIECE, 6) },
      { at: READ_LIST, bytes: words(READ_PIECE, 1) },
      { at: SECOND_NAME, bytes: text(FRESH) },
      { at: PIECE, bytes: text("ready\n") },
      { at: REQUEST, bytes: text(START) },
    ],
  })
}
