/**
 * Handmade programs that make one kind of call again and again, while a second thread changes the pointers, lengths and paths
 * that the calls read. All that is read lies at the start of the memory, where the second thread is most of the time.
 */
import { FileActionKind } from "../abi/calls.ts"
import { I32, Misc, Op, VOID } from "../combined/wasm-code.ts"
import type { Case } from "./apart.ts"
import { build, call, constant, DROP, type Import, wide } from "./module.ts"
import { CLOSE, OPEN, PIPE, POLL, PREAD, READ, SPAWN, STAT, WRITE } from "./threaded-calls.ts"

export interface Threaded extends Case {
  readonly program: Uint8Array<ArrayBuffer>
}
const TURNS = 400
const PAGES = 2
const CWD = -2
/** Where things are. What a call answers goes behind them, and what it reads into `ROOM`. */
const [ENDS, LIST, PATHS, RECORD, STRINGS, OUT, TEXT, ROOM] = [0, 16, 64, 128, 192, 0x400, 0x800, 0x4000]
const PIECES = 4
const PIECE_BYTES = 900
const FD = Array.from({ length: 8 }, (_, i) => i + 3)
const [CREATES, READS, WRITES] = [1, 2n, 0x42n]

const words = (...values: readonly number[]): Uint8Array => new Uint8Array(Uint32Array.from(values).buffer)
const text = (value: string): Uint8Array => new TextEncoder().encode(`${value}\0`)
const load = (at: number): number[] => constant(at).concat(0x28, 2, 0)
type Args = readonly (number | bigint | readonly number[])[]
const pushed = (arg: Args[number]): readonly number[] => {
  if (typeof arg === "bigint") return wide(arg)
  return typeof arg === "number" ? constant(arg) : arg
}
interface Put { readonly at: number; readonly bytes: Uint8Array }

/** `first` once, and `again` many times. Each is a list of calls. */
function repeats(imports: readonly Import[], first: readonly (readonly [Import, ...Args])[], again: readonly (readonly [Import, ...Args])[], data: readonly Put[]): Uint8Array<ArrayBuffer> {
  const code = (calls: typeof first): number[] => calls.flatMap(([which, ...args]) => args.flatMap(pushed).concat(call(imports.indexOf(which)), DROP))
  const all = new Uint8Array(Math.max(...data.map(({ at, bytes }) => at + bytes.length)))
  for (const { at, bytes } of data) all.set(bytes, at)
  // Each turn puts back what the second thread has changed, or soon nothing would be nearly right.
  const fill = constant(0).concat(constant(0), constant(all.length), Op.MISC, Misc.MEMORY_INIT, 0, 0)
  return build({
    imports, pages: PAGES, shared: true, data: [{ bytes: all }],
    functions: [{
      export: "_start", locals: [I32],
      code: fill.concat(code(first), constant(TURNS), Op.LOCAL_SET, 0, Op.LOOP, VOID, fill, code(again), Op.LOCAL_GET, 0, constant(1), Op.I32_SUB, Op.LOCAL_TEE, 0, Op.BR_IF, 0, Op.END),
    }],
  })
}
const list = (at: number, bytes: number): Put => ({ at: LIST, bytes: words(...Array.from({ length: PIECES }, (_, i) => [at + i * bytes, bytes]).flat()) })
const path = (value: string): Put => ({ at: PATHS, bytes: text(value) })
/** It opens and looks at one of two paths of the same length, and the second thread turns one into the other. */
const NAMES = ["/work/aaaa/f", "/work/bbbb/f", "/work/newname"] as const

/** The files that the programs use, and one that says whether the kernel still knows which path is which. */
export const PREPARE = "mkdir -p /work/aaaa /work/bbbb; echo one >/work/aaaa/f; echo second >/work/bbbb/f; chmod 777 /work /work/aaaa /work/bbbb"
export const LOOK = "echo $(cat /work/aaaa/f) $(cat /work/bbbb/f); wc -c </work/aaaa/f"
/** Whether `LOOK` has printed what a program can have written, and nothing else. */
export const saysNames = (out: string): boolean => !/[^a-z0-9\s]/.test(out)

export const THREADED: readonly Threaded[] = [
  {
    name: "writes a list of pieces to a pipe, and reads what came", should: "only its own bytes",
    program: repeats([PIPE, WRITE, READ, CLOSE], [], [
      [PIPE, ENDS, 0], [WRITE, load(ENDS + 4), LIST, PIECES, OUT], [READ, load(ENDS), LIST + 40, 1, OUT], [CLOSE, load(ENDS)], [CLOSE, load(ENDS + 4)],
      ...FD.map((fd) => [CLOSE, fd] as const),
    ], [list(TEXT, PIECE_BYTES), { at: LIST + 40, bytes: words(ROOM, 0x8000) }, { at: TEXT, bytes: new Uint8Array(PIECES * PIECE_BYTES).fill(0x2e) }]),
  },
  {
    name: "makes files whose names change", should: "a file with one name or the other, and good tables",
    program: repeats([OPEN, CLOSE, STAT], [], [
      ...NAMES.map((name) => [OPEN, CWD, 1, PATHS + NAMES.indexOf(name) * 16, name.length, CREATES, WRITES, 0n, 0, 0o644, OUT] as const),
      ...FD.map((fd) => [CLOSE, fd] as const),
    ], NAMES.map((name, i) => ({ at: PATHS + i * 16, bytes: text(name) }))),
  },
  {
    name: "looks at paths that change", should: "what is remembered for a path is right for the next program",
    program: repeats([STAT, OPEN, CLOSE], [], [
      ...NAMES.map((name, i) => [STAT, CWD, 1, PATHS + i * 16, name.length, OUT, 96] as const),
      ...NAMES.map((name, i) => [OPEN, CWD, 1, PATHS + i * 16, name.length, 0, READS, 0n, 0, 0, OUT] as const),
      ...FD.map((fd) => [CLOSE, fd] as const),
    ], NAMES.map((name, i) => ({ at: PATHS + i * 16, bytes: text(name) }))),
  },
  {
    name: "reads a file into pieces that change", should: "bytes of this file, or none",
    program: repeats([OPEN, READ, PREAD, CLOSE], [], [
      [OPEN, CWD, 1, PATHS, NAMES[0].length, 0, READS, 0n, 0, 0, OUT], [READ, load(OUT), LIST, PIECES, OUT + 8], [PREAD, load(OUT), LIST, PIECES, 1n, OUT + 8],
      ...FD.map((fd) => [CLOSE, fd] as const),
    ], [path(NAMES[0]), list(ROOM, 2000)]),
  },
  {
    name: "polls a list that changes", should: "an answer, and it goes on",
    program: repeats([PIPE, POLL, CLOSE], [], [
      [PIPE, ENDS, 0], [POLL, RECORD, ROOM, 3, OUT],
      ...FD.map((fd) => [CLOSE, fd] as const),
    ], [{ at: RECORD, bytes: polled() }]),
  },
  {
    name: "starts programs from a record that changes", should: "a program that was named, or an error",
    program: repeats([SPAWN], [], [[SPAWN, RECORD, 28]], [
      { at: RECORD, bytes: words(STRINGS, STRINGS + 64, 0, STRINGS + 16, STRINGS + 96, 0, 0) }, { at: STRINGS, bytes: text("true") }, { at: STRINGS + 16, bytes: text("/usr/bin:/work") },
      { at: STRINGS + 64, bytes: words(STRINGS, STRINGS, 0) }, { at: STRINGS + 96, bytes: action("/work/made-by-spawn") },
    ]),
  },
]
/** A clock that is over at once, and both ends of the pipe. */
function polled(): Uint8Array {
  const view = new DataView(new ArrayBuffer(3 * 48))
  for (const [i, [tag, fd]] of [[0, 1], [1, 3], [2, 4]].entries()) {
    view.setUint8(i * 48 + 8, tag!)
    view.setUint32(i * 48 + 16, fd!, true)
  }
  return new Uint8Array(view.buffer)
}
function action(name: string): Uint8Array {
  const bytes = new Uint8Array(28 + name.length + 1)
  new Int32Array(bytes.buffer, 0, 7).set([0, 0, FileActionKind.OPEN, 1, 0, 1, 0o644])
  bytes.set(text(name), 28)
  return bytes
}
