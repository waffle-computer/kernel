/** Small programs that start others. */
import { WaitOption } from "../../../kernel/abi/wire.ts"
import { I32, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP, type Func, type Import } from "../worker/module.ts"

const EXIT: Import = {
  module: "wasi_snapshot_preview1",
  name: "proc_exit",
  params: [I32],
  results: [],
}
const own = (name: string, count: number): Import => ({
  module: "runtime_proc",
  name,
  params: Array.from({ length: count }, () => I32),
  results: [I32],
})
const [I32_LOAD, I32_LT_S] = [0x28, 0x48]
const words = (...all: readonly number[]): Uint8Array => new Uint8Array(new Uint32Array(all).buffer)

/** Ends with this status. */
export const ending = (status: number, padding = 0): Uint8Array<ArrayBuffer> =>
  build({
    imports: [EXIT],
    functions: [{ code: constant(status).concat(call(0)), export: "_start" }],
    customs: [["padding", new Uint8Array(padding)]],
  })
/** Where the record for `exec` and `posix_spawn` is, with a path and nothing else. */
enum At {
  RECORD = 0,
  STRINGS = 40,
  EVENT = 56,
  STATUS = 64,
  PATH = 96,
}
const EXEC_BYTES = 12
const SPAWN_BYTES = 36
const starting = (path: string, imports: readonly Import[], func: Func): Uint8Array<ArrayBuffer> =>
  build({
    imports: [EXIT].concat(imports),
    functions: [{ ...func, export: "_start" }],
    data: [
      { at: At.RECORD, bytes: words(At.PATH, At.STRINGS, At.STRINGS + 8) },
      { at: At.STRINGS, bytes: words(At.PATH) },
      { at: At.PATH, bytes: new TextEncoder().encode(`${path}\0`) },
    ],
  })
/** The errno in the first local, with a minus sign, becomes the status. */
const failing = constant(0).concat(Op.LOCAL_GET, 0, Op.I32_SUB, call(0))
/** Goes on as the program at `path`, or ends with the errno. */
export const execs = (path: string): Uint8Array<ArrayBuffer> =>
  starting(path, [own("exec", 2)], {
    locals: [I32],
    code: constant(At.RECORD).concat(constant(EXEC_BYTES), call(1), Op.LOCAL_SET, 0, failing),
  })
/** Ends as a child does that is the program at `path`, or with the errno when there is none. */
export const spawns = (path: string): Uint8Array<ArrayBuffer> =>
  starting(path, [own("spawn", 2), own("waitid", 4)], {
    locals: [I32],
    code: constant(At.RECORD).concat(
      constant(SPAWN_BYTES),
      call(1),
      [Op.LOCAL_TEE, 0],
      constant(0),
      [I32_LT_S, Op.IF, VOID],
      failing,
      Op.END,
      constant(0),
      constant(0),
      constant(WaitOption.EXITED),
      constant(At.EVENT),
      call(2),
      DROP,
      constant(At.STATUS),
      [I32_LOAD, 2, 0],
      call(0),
    ),
  })
