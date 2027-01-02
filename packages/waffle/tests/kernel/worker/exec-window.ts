/** Two readers wake at EOF. One gives up a shared memory just as the other needs one. */
import { WasmValType } from "../../../memory/wasm-format.ts"
import { I32, Misc, Op, VOID } from "../../../kernel/worker/wasm-code.ts"
import { build, call, constant, DROP, global, type Shape } from "./module.ts"
import { SLEEP, sleepFor, timeOf } from "./sleep.ts"
import {
  add,
  DONE,
  EXIT,
  exit,
  moves,
  read,
  SPAWN,
  spawnOrExit,
  SUM,
  threaded,
  words,
} from "./threaded.ts"

const copy = (length: number) =>
  [0, 0, length].flatMap(constant).concat(Op.MISC, Misc.MEMORY_INIT, 0, 0)
const READ = moves("fd_read")
const EXEC = { module: "runtime_proc", name: "exec", params: [I32, I32], results: [I32] }
const YIELD = { module: "wasi_snapshot_preview1", name: "sched_yield", params: [], results: [I32] }
const COMMAND = "/usr/bin/nproc"
const FIRST = 42
const COUNT = 3
const PAUSE = 64

/** Passive data keeps the program eligible for sharing. Its start copies the record into memory. */
function reader(path: string, globals?: Shape["globals"]) {
  const record = words(64, 32, 40)
  const bytes = new Uint8Array(128)
  bytes.set(record)
  bytes.set(words(64), 32)
  bytes.set(words(512, 1), 48)
  bytes.set(new TextEncoder().encode(path), 64)
  const main = copy(bytes.length).concat(
    [0, 48, 1, 56].flatMap(constant),
    call(2),
    DROP,
    constant(0),
    constant(record.length),
    call(3),
    DROP,
    exit(constant(1)),
  )
  const data = [{ bytes }]
  if (globals)
    return threaded({ main, globals, thread: [], data, imports: [EXIT, SPAWN, READ, EXEC] })
  return build({
    imports: [EXIT, YIELD, READ, EXEC],
    data,
    functions: [{ code: main, export: "_start" }],
  })
}

/** A late return to the pool used to reset this live instance under its next thread. */
function receiver() {
  const bytes = new Uint8Array(PAUSE + 16)
  bytes.set(timeOf(0n, 20_000_000), PAUSE)
  const nap = sleepFor(PAUSE, 2)
  const wrong = (value: readonly number[]) => add(SUM, [Op.GLOBAL_GET, 0].concat(value, Op.I32_NE))
  const argument = [Op.LOCAL_GET, 1]
  const main = copy(bytes.length).concat(
    Array.from({ length: COUNT }, (_, i) => spawnOrExit(i + 1)).flat(),
    Op.LOOP,
    VOID,
    read(DONE),
    constant(COUNT),
    Op.I32_NE,
    Op.IF,
    VOID,
    nap,
    Op.BR,
    1,
    Op.END,
    Op.END,
    wrong(constant(FIRST)),
    exit(read(SUM)),
  )
  const thread = wrong(constant(FIRST)).concat(
    argument,
    Op.GLOBAL_SET,
    0,
    nap,
    wrong(argument),
    nap,
    add(DONE, constant(1)),
  )
  return threaded({
    imports: [EXIT, SPAWN, SLEEP],
    globals: [global(FIRST)],
    data: [{ bytes }],
    main,
    thread,
  })
}

export function execPrograms(folder: string): Record<string, Uint8Array<ArrayBuffer>> {
  return {
    together: reader(COMMAND, [global(1)]),
    separate: reader(COMMAND, [global(1), [WasmValType.F32, 1, Op.F32_CONST, 0, 0, 0, 0, Op.END]]),
    private: reader(folder + "/receiver"),
    receiver: receiver(),
  }
}

export const EXEC_OUTPUT = "0\ngave 0\ntook 0\n0\n"
export const execWindows = ["together", "separate"].flatMap((first) =>
  [false, true].map((reverse) => {
    const give = `./${first} <&3 >/dev/null & p=$!`
    const take = "./private <&3 & q=$!"
    const pair = reverse ? [take, give] : [give, take]
    return {
      name: `exec window ${first}, ${reverse ? "take first" : "give first"}`,
      script: `nproc >/dev/null; ./receiver; echo $?; sleep 0.1 | { exec 3<&0; ${pair.join("; ")}; exec 3<&-; wait $p; echo gave $?; wait $q; echo took $?; }; ./receiver; echo $?`,
    }
  }),
)
