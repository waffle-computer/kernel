/** The programs of the tests in this folder. */
import { WaitOption } from "../../../../kernel/abi/wire.ts"
import { I32, Op, VOID } from "../../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP, type Func, type Import } from "../../worker/module.ts"

/** Too large to be compiled at once, and to be read in one go. */
export const LARGE = 300 * 1024

const WASI = "wasi_snapshot_preview1"
const EXIT: Import = { module: WASI, name: "proc_exit", params: [I32], results: [] }
const own = (name: string, count: number): Import => ({
  module: "runtime_proc",
  name,
  params: Array.from({ length: count }, () => I32),
  results: [I32],
})
const [I32_LOAD, I32_LT_S] = [0x28, 0x48]
export const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)
const words = (...all: readonly number[]): Uint8Array => new Uint8Array(new Uint32Array(all).buffer)

/** How much memory a program begins with, in pages. */
type Size = { readonly pages?: number }
/** Ends with this status. Two of them differ in their first and in their last bytes. */
export const ending = (
  status: number,
  padding = LARGE,
  { pages }: Size = {},
): Uint8Array<ArrayBuffer> =>
  build({
    pages,
    imports: [EXIT],
    functions: [{ code: constant(status).concat(call(0)), export: "_start" }],
    customs: [["padding", new Uint8Array(padding).fill(status)]],
  })
/** A record that names a program and no arguments, for `exec` and `posix_spawn`. */
enum At {
  RECORD = 0,
  STRINGS = 32,
  STATUS = 48,
  NAME = 64,
  SEARCH = 96,
}
const EXEC_BYTES = 12
const SPAWN_BYTES = 36
const starting = (
  name: string,
  imports: readonly Import[],
  func: Func,
  { search, pages }: Size & { readonly search?: string } = {},
): Uint8Array<ArrayBuffer> =>
  build({
    pages,
    imports: [EXIT].concat(imports),
    functions: [{ ...func, export: "_start" }],
    data: [
      {
        at: At.RECORD,
        bytes: words(At.NAME, At.STRINGS, At.STRINGS + 8, search === undefined ? 0 : At.SEARCH),
      },
      { at: At.STRINGS, bytes: words(At.NAME) },
      { at: At.NAME, bytes: bytesOf(`${name}\0`) },
      { at: At.SEARCH, bytes: bytesOf(`${search ?? ""}\0`) },
    ],
  })
/** The errno on top of the stack, with a minus sign, becomes the status. */
const failing = [Op.LOCAL_SET, 0].concat(constant(0), Op.LOCAL_GET, 0, Op.I32_SUB, call(0))
/** Goes on as another program, or ends with the errno. */
export const execs = (name: string, size?: Size): Uint8Array<ArrayBuffer> => {
  const code = constant(At.RECORD).concat(constant(EXEC_BYTES), call(1), failing)
  return starting(name, [own("exec", 2)], { locals: [I32], code }, size)
}
const SPAWNING: Func = {
  locals: [I32],
  code: constant(At.RECORD).concat(
    constant(SPAWN_BYTES),
    call(1),
    [Op.LOCAL_TEE, 0],
    constant(0),
    [I32_LT_S, Op.IF, VOID, Op.LOCAL_GET, 0],
    failing,
    Op.END,
    constant(0),
    constant(0),
    constant(WaitOption.EXITED),
    constant(At.STATUS - 8),
    call(2),
    DROP,
    constant(At.STATUS),
    [I32_LOAD, 2, 0],
    call(0),
  ),
}
/** Ends as its child does, or with the errno when there is none. With `search` it looks for the name in those folders. */
export const spawns = (name: string, search?: string): Uint8Array<ArrayBuffer> =>
  starting(name, [own("spawn", 2), own("waitid", 4)], SPAWNING, { search })
const [I32_EQZ, I32_EQ, I32_ADD, I32_AND, I32_SHL] = [0x45, 0x46, 0x6a, 0x71, 0x74]
/** So many refusals count as one in the status of `spawnsSeveral`, next to those that ran. */
export const REFUSED_SHIFT = 4
/** Starts `count` at once and then waits for all. Its status says how many ended with `status` and how many were refused. */
export const spawnsSeveral = (
  name: string,
  count: number,
  status: number,
): Uint8Array<ArrayBuffer> => {
  const all = <T>(code: readonly T[]): T[] => Array.from({ length: count }, () => code).flat()
  const add = (code: readonly number[]): number[] =>
    [Op.LOCAL_GET, 0].concat(code, I32_ADD, Op.LOCAL_SET, 0)
  const start = constant(At.RECORD).concat(constant(SPAWN_BYTES), call(1), constant(0), I32_LT_S)
  const wait = constant(0).concat(
    constant(0),
    constant(WaitOption.EXITED),
    constant(At.STATUS - 8),
    call(2),
    I32_EQZ,
  )
  const code = all(add(start.concat(constant(REFUSED_SHIFT), I32_SHL))).concat(
    all(add(wait.concat(constant(At.STATUS), I32_LOAD, 2, 0, constant(status), I32_EQ, I32_AND))),
    [Op.LOCAL_GET, 0],
    call(0),
  )
  return starting(name, [own("spawn", 2), own("waitid", 4)], { locals: [I32], code })
}
export const [SYSTEM, LOOKED_AT, OTHER] = [100, 101, 102]
export const [ONE, TWO] = [ending(LOOKED_AT), ending(OTHER)]
