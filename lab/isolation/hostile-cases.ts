/** Programs that no compiler makes. Each is run from a shell beside a neighbour, see `neighbour.ts`. */
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { build, call, constant, DROP, type Func, global, type Import, type Shape } from "./module.ts"
import { I32, Kind, Misc, Op, VOID } from "../combined/wasm-code.ts"
import { EINVAL, SignalMode } from "../../packages/waffle/kernel/core-ts/abi/wire.ts"
import { nsOf } from "../../packages/waffle/kernel/core-ts/files/src/time.ts"
import type { Neighbourhood } from "./neighbour.ts"
import type { Case } from "./apart.ts"
import { CLAIM, PIPE, TIMER } from "./threaded-calls.ts"

export interface Hostile extends Case {
  /** Files to run, `/work/h0` and so on. */
  readonly programs: readonly Uint8Array[]
  /** By default each program once. */
  readonly script?: string
  /** What the case itself can see that is wrong. */
  readonly look?: (n: Neighbourhood, out: string) => Promise<string | undefined> | string | undefined
  readonly prepare?: (n: Neighbourhood) => void
}
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const FS = "runtime_fs"
const EXIT: Import = { module: WASI, name: "proc_exit", params: [I32], results: [] }
const WRITE: Import = { module: WASI, name: "fd_write", params: [I32, I32, I32, I32], results: [I32] }
const MKDIR: Import = { module: WASI, name: "path_create_directory", params: [I32, I32, I32], results: [I32] }
const RMDIR: Import = { module: WASI, name: "path_remove_directory", params: [I32, I32, I32], results: [I32] }
const READ: Import = { module: WASI, name: "fd_read", params: [I32, I32, I32, I32], results: [I32] }
const POLL: Import = { module: WASI, name: "poll_oneoff", params: [I32, I32, I32, I32], results: [I32] }
const IOCTL: Import = { module: PROC, name: "ioctl", params: [I32, I32, I32], results: [I32] }
const KILL: Import = { module: PROC, name: "kill", params: [I32, I32], results: [I32] }
const SIGNAL: Import = { module: PROC, name: "signal", params: [I32, I32], results: [I32] }
const [LOAD, STORE] = [[0x28, 2, 0], [0x36, 2, 0]]
const USR1 = 10
const LOOP_FOREVER = [Op.LOOP, 0x40, Op.BR, 0, Op.END]
export const text = (value: string): Uint8Array => new TextEncoder().encode(value)
const start = (code: readonly number[], more: Partial<Func> = {}): Func => ({ code, export: "_start", ...more })
const only = (shape: Partial<Shape>): Uint8Array => build({ functions: [start([])], ...shape })
/** Prints `what`, so that a look at the output says which program ran. */
const prints = (what: string): Uint8Array => build({
  imports: [WRITE],
  functions: [start(constant(1).concat(constant(0), constant(1), constant(12), call(0), DROP))],
  data: [{ at: 0, bytes: new Uint8Array(new Uint32Array([16, what.length]).buffer) }, { at: 16, bytes: text(what) }],
})
/** Calls itself until the stack is full, and makes and removes a directory at each depth. */
const DEEP = build({
  imports: [MKDIR, RMDIR],
  functions: [
    start(call(3)),
    { code: constant(3).concat(constant(0), constant(4), call(0), DROP, constant(3), constant(0), constant(4), call(1), DROP, call(3)) },
  ],
  data: [{ at: 0, bytes: text("deep") }],
})
const [TRY_TABLE, OLD_TRY, OLD_CATCH_ALL, CATCH_ALL] = [0x1f, 0x06, 0x19, 0x02]
const LEAVES = constant(3).concat(call(1))
/** Goes on for good when it can catch what ends it. */
const catches = (code: readonly number[]): Uint8Array => build({
  imports: [WRITE, EXIT],
  functions: [start(code.concat(constant(1), constant(0), constant(1), constant(12), call(0), DROP, LOOP_FOREVER))],
  data: [{ at: 0, bytes: new Uint8Array(new Uint32Array([16, 6]).buffer) }, { at: 16, bytes: text("alive ") }],
})
const smuggle = (value: number): Uint8Array => only({ functions: [start(constant(value).concat(Op.GLOBAL_SET, 0))] })
const forks = (code: readonly number[]): Func => ({ results: [I32], code, export: "__wafflify_state" })

export const HOSTILE: readonly Hostile[] = [
  { name: "no _start", should: "status 126", programs: [build({ functions: [{ code: [] }] })] },
  { name: "_start is the memory", should: "status 126", programs: [build({ functions: [{ code: [] }], exports: [["_start", Kind.MEMORY, 0]] })] },
  { name: "_start with a parameter", should: "status 126, or it runs", programs: [only({ functions: [start([], { params: [I32] })] })] },
  { name: "the memory is not exported", should: "status 126", programs: [only({ memoryExport: "" })] },
  { name: "the export `memory` is a function", should: "status 126", programs: [only({ memoryExport: "", exports: [["memory", Kind.FUNCTION, 0]] })] },
  { name: "an import from __proto__", should: "status 126", programs: [only({ imports: [{ module: "__proto__", name: "then", params: [], results: [] }] })], look: polluted },
  { name: "imports that replace what Object can do", should: "status 126", programs: [only({ imports: ["keys", "entries", "is", "assign", "create"].map((name) => ({ module: "constructor", name, params: [], results: [] })) })], look: polluted },
  { name: "an import named __proto__", should: "status 126", programs: [only({ imports: [{ module: WASI, name: "__proto__", params: [], results: [] }, { module: PROC, name: "toString", params: [], results: [] }] })], look: polluted },
  { name: "an import that nobody has", should: "status 126, or an error when it is called", programs: [only({ imports: [{ module: "env", name: "secret", params: [], results: [] }] })] },
  ...[70_000, 0, -1].map((value): Hostile => ({
    name: `writes ${value} to the global that the kernel adds`, should: "refused, since the module is not valid", programs: [smuggle(value)], script: "/work/h0; echo $?; /work/h0; echo $?; /work/h0; echo $?",
    look: refused,
  })),
  { name: "calls the function that clears memory", should: "refused, since the module is not valid", programs: [only({ functions: [start(constant(0).concat(constant(65536), call(4)))] })], script: "/work/h0; echo $?", look: refused },
  { name: "a memory of 4 GiB", should: "a killed program", programs: [only({ pages: 65_536 })] },
  { name: "a memory of 4 GiB, eight times", should: "a killed program", programs: [only({ pages: 65_536 })], script: "for i in 1 2 3 4 5 6 7 8; do /work/h0 & done; wait; echo $?" },
  { name: "data at 0 and at 2 GiB", should: "status 126", programs: [only({ data: [{ at: 0, bytes: text("x") }, { at: 0x7fff_fff0, bytes: text("y") }] })] },
  { name: "never ends and never asks", should: "killed, and others go on", programs: [only({ functions: [start(LOOP_FOREVER)] })] },
  { name: "never ends in the function that says whether it forks", should: "it is not asked", programs: [only({ functions: [start([]), forks(LOOP_FOREVER.concat(constant(0)))] })] },
  { name: "says that it forks and has none of the rest", should: "a killed program", programs: [only({ functions: [start([]), forks(constant(ContinuationAbi.modes.CAPTURED))] })] },
  {
    name: "says that it has handled a signal, and leaves it", should: "killed, and others go on",
    programs: [only({
      imports: [KILL, SIGNAL],
      functions: [start(constant(USR1).concat(constant(SignalMode.HANDLE), call(1), DROP, constant(0), constant(USR1), call(0), DROP)), { results: [I32], code: constant(1), export: "__waffle_signal_dispatch" }],
    })],
  },
  ...[
    { what: "never ends", code: LOOP_FOREVER.concat(constant(0)) },
    { what: "says that it forks", code: constant(ContinuationAbi.modes.CAPTURED) },
    { what: "says that it saves its stack", code: constant(ContinuationAbi.modes.CAPTURE) },
  ].map(({ what, code }): Hostile => ({
    name: `${what} in the function that says whether it forks, after a signal handler`, should: "it is not asked, and status 0",
    programs: [only({
      imports: [KILL, SIGNAL, CLAIM],
      functions: [
        start(constant(USR1).concat(constant(SignalMode.HANDLE), call(1), DROP, constant(0), constant(USR1), call(0), DROP)),
        { results: [I32], code: constant(128).concat(call(2), DROP, constant(1)), export: "__waffle_signal_dispatch" },
        forks(code),
      ],
    })],
    script: "/work/h0; echo $?", look: (_, out) => (out === "0\n" ? undefined : `says ${JSON.stringify(out)}`),
  })),
  { name: "never ends in its start function", should: "killed, and others go on", programs: [only({ functions: [start([]), { code: LOOP_FOREVER }], start: 1 })] },
  { name: "calls the kernel in its start function", should: "status 3", programs: [only({ imports: [EXIT], functions: [start([]), { code: constant(3).concat(call(0)) }], start: 2 })], script: "/work/h0; echo $?; /work/h0; echo $?", look: (_, out) => (out === "3\n3\n" ? undefined : `says ${JSON.stringify(out)}`) },
  { name: "fills its stack in the middle of calls", should: "status 139", programs: [DEEP], script: "/work/h0; echo $?; /work/h0; echo $?" },
  { name: "a size instruction in five bytes", should: "it runs, or status 126", programs: [only({ functions: [start([Op.MEMORY_SIZE, 0x80, 0x80, 0x80, 0x80, 0, DROP])] })] },
  { name: "an unknown section and ten names for one function", should: "it runs", programs: [only({ exports: Array.from({ length: 10 }, (_, i) => [`again${i}`, Kind.FUNCTION, 0] as const), customs: [["name", new Uint8Array(20).fill(0xff)]] })] },
  { name: "an address outside its memory for a call about terminals", should: "EFAULT or an end", programs: [only({ imports: [IOCTL], functions: [start(constant(0).concat(constant(0x5413), constant(-8), call(0), DROP))] })] },
  // 256 MiB of zeros are 32 million empty pieces, or five million things to poll, each of them descriptor 0.
  { name: "reads into 32 million empty pieces", should: "EINVAL at once", programs: [only({ imports: [READ, EXIT], pages: 4096, functions: [start(constant(0).concat(constant(64), constant(33_000_000), constant(0), call(0), call(1)))] })], script: "/work/h0; echo $?", look: invalid },
  { name: "polls five million things", should: "EINVAL at once", programs: [only({ imports: [POLL, EXIT], pages: 8192, functions: [start(constant(64).concat(constant(1 << 28), constant(5_000_000), constant(0), call(0), call(1)))] })], script: "/work/h0; echo $?", look: invalid },
  { name: "drops a segment that it does not have", should: "status 126", programs: [only({ functions: [start([Op.MISC, Misc.DATA_DROP, 9])] })] },
  { name: "two programs with the time 0", should: "each runs itself", programs: [prints("first "), prints("second ")], prepare: (n) => times(n, 0), look: (_, out) => (out === "first second " ? undefined : `prints ${JSON.stringify(out)}`) },
  {
    name: "a new program with the number and the time of an old one", should: "the new one runs", programs: [prints("first "), prints("second ")],
    prepare: (n) => times(n, 1000), script: "/work/h0",
    look: async (n) => {
      n.host.files.actFor(0, 0)
      n.host.files.unlink(1, "/work/h0")
      await n.host.files.put("/work/h0", prints("second "), 0o755)
      times(n, 1000)
      const { result } = await n.beside("/work/h0")
      return result?.out === "second " ? undefined : `prints ${JSON.stringify(result?.out)}`
    },
  },
  {
    name: "makes the list of a write empty while the write waits", should: "the write ends with what it had written, and status 0", programs: [forgetful()], script: "/work/h0; echo $?",
    look: (_, out) => (out === "0\n" ? undefined : `says ${JSON.stringify(out)}`),
  },
  { name: "catches everything around its own end", should: "status 3", programs: [catches([Op.BLOCK, VOID, TRY_TABLE, VOID, 1, CATCH_ALL, 0].concat(LEAVES, Op.END, Op.END))], script: "/work/h0; echo $?", look: ended },
  { name: "the same with the older instructions", should: "status 3, or refused", programs: [catches([OLD_TRY, VOID].concat(LEAVES, OLD_CATCH_ALL, Op.END))], script: "/work/h0 2>/dev/null; echo $?", look: ended },
  { name: "kills everybody", should: "EPERM for what is not its child", programs: [], script: "i=1; while [ $i -lt 40 ]; do [ $i = $$ ] || kill -9 $i 2>/dev/null; i=$((i+1)); done; echo alive", look: (_, out) => (out === "alive\n" ? undefined : `says ${JSON.stringify(out)}`) },
]

/** Writes more to its own pipe than fits. A timer runs a handler that says the piece has no bytes, and the call is made again. */
function forgetful(): Uint8Array {
  const [ENDS, LIST, OUT, TIME, INFO, TEXT] = [0, 16, 32, 64, 128, 1024]
  const [ALARM, HANDLED_AND_RESTARTS] = [14, 3]
  const words = (...values: number[]): Uint8Array => new Uint8Array(Uint32Array.from(values).buffer)
  return build({
    imports: [PIPE, WRITE, SIGNAL, TIMER, CLAIM], pages: 4,
    functions: [
      start(constant(ENDS).concat(
        constant(0), call(0), DROP, constant(ALARM), constant(SignalMode.HANDLE), call(2), DROP, constant(0), constant(TIME), constant(0), call(3), DROP,
        constant(ENDS + 4), LOAD, constant(LIST), constant(1), constant(OUT), call(1), DROP,
      )),
      { results: [I32], export: "__waffle_signal_dispatch", code: constant(INFO).concat(call(4), DROP, constant(LIST + 4), constant(0), STORE, constant(HANDLED_AND_RESTARTS)) },
    ],
    // 30 ms from now, once.
    data: [{ at: LIST, bytes: words(TEXT, 200_000) }, { at: TIME, bytes: words(0, 0, 0, 0, 0, 0, 30_000, 0) }],
  })
}

const DESCRIBED = ["keys", "entries", "is", "assign", "create"] as const
const GOOD = DESCRIBED.map((name) => Object[name])
function polluted(): string | undefined {
  const bare = {} as Record<string, unknown>
  for (const name of ["then", "keys"]) if (bare[name] !== undefined) return `every object has \`${name}\` now`
  const changed = DESCRIBED.findIndex((name, i) => Object[name] !== GOOD[i])
  return changed < 0 ? undefined : `Object.${DESCRIBED[changed]} is another function now`
}
/** The program ends with what the call answered. */
function invalid(_: Neighbourhood, out: string): string | undefined {
  return out === `${EINVAL}\n` ? undefined : `answers ${out.trim()}`
}
function times({ host: { files } }: Neighbourhood, ms: number): void {
  files.actFor(0, 0)
  for (const i of [0, 1]) {
    const handle = files.open(1, `/work/h${i}`, 1024, 0)
    files.utimes(handle, nsOf(ms), nsOf(ms))
    files.close(handle)
  }
}
/** `dash` reads a file that is no program as a script, as in Linux. It does not get far, and that is status 2. */
const REFUSED = ["2", "126"]
function refused(_: Neighbourhood, out: string): string | undefined {
  return out !== "" && out.trim().split("\n").every((status) => REFUSED.includes(status)) ? undefined : `it ran: ${JSON.stringify(out)}`
}
function ended(_: Neighbourhood, out: string): string | undefined {
  return ["3"].concat(REFUSED).includes(out.trim()) ? undefined : `says ${JSON.stringify(out.slice(0, 100))}`
}
