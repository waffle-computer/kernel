import { InterruptProfile, type InterruptRewriteProfile } from "../../core/interrupt-profile.js"
import { RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { ContinuationAbi as abi } from "../../interrupt/continuation-abi.js"
import { loadWafflify, type WafflifyResult } from "../../interrupt/wafflify-prepare.js"
import { SigchldCode } from "../../proc/directory/admission.js"
import { WaitIdOptions, WaitIdType } from "../../proc/types.js"
import { PAGE_BYTES } from "../../memory/wasm-pages.js"
import { KIND_SCALE, MemoryGuest, MemoryRequest } from "./memory-limit-protocol.js"
import { threadedCaller } from "./memory-limit-threads.js"
import { compileWat } from "./preview1-runtime.js"

// The threaded fixture keeps its globals, guard and thread stack in its second page. Both guests use
// words of the first page and give the fork arena a page of its own.
const ARENA_PAGE = 2
const PAGES = ARENA_PAGE + abi.static_arena.bytes / PAGE_BYTES
const ARENA = ARENA_PAGE * PAGE_BYTES
const RESULT = 40_000
const IOVEC = 40_064
const COUNT = 40_072
const BYTE = 40_080
const SPAWN = 41_000
const EXEC = 42_000
/** Where `waitid` writes these in its result. */
const SI_CODE = 4
const SI_STATUS = 8

const { host_module: proc, intrinsic_module: intrinsic, ...forkImport } = abi.imports
const imports = `
  (import "${intrinsic}" "${forkImport.suspend}" (func $suspend (param i32 i32) (result i32)))
  (import "${proc}" "${forkImport.fork_reserve}" (func $reserve (result i32)))
  (import "${proc}" "${forkImport.fork_resume}" (func $resume (result i32)))
  (import "${proc}" "signal" (func $signal (param i32 i32) (result i32)))
  (import "${proc}" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "${proc}" "exec" (func $exec (param i32 i32) (result i32)))
  (import "${proc}" "job_of" (func $job_of (param i32) (result i32)))
  (import "${proc}" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (import "${proc}" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))`

const critical = (mode: number) => `(drop (call $signal (i32.const 0) (i32.const ${mode})))`
const enter = critical(RuntimeSignalMode.CRITICAL_ENTER)
const leave = critical(RuntimeSignalMode.CRITICAL_EXIT)

/** libc's order of calls: a threaded caller defers its signals before the reservation. */
function fork(threaded: boolean) {
  const [before, refused, after] = threaded ? [enter, leave, ""] : ["", "", enter]
  return `(func $fork (result i32) (local $result i32)
    ${before}
    (local.set $result (call $reserve))
    (if (local.get $result) (then ${refused} (return (local.get $result))))
    ${after}
    (drop (call $suspend (i32.const ${ARENA}) (i32.const ${abi.static_arena.bytes})))
    (local.set $result (call $resume))
    ${leave}
    (local.get $result))`
}

const encodeRequest = (executable: MemoryGuest, options: object) =>
  new TextEncoder().encode(
    JSON.stringify({ executable, argv: [executable], env: {}, cwd: "/", ...options }),
  )
const spawnRequest = encodeRequest(MemoryGuest.CHILD, { job: -1, fds: [] })
const execRequest = encodeRequest(MemoryGuest.REPLACED, { exactDescriptors: true })
const data = (address: number, bytes: Uint8Array) =>
  `(data (i32.const ${address}) "${Array.from(bytes, (byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("")}")`
const requestData = data(SPAWN, spawnRequest) + data(EXEC, execRequest)

const isRequest = (byte: MemoryRequest) =>
  `(i32.eq (i32.load8_u (i32.const ${BYTE})) (i32.const ${byte.charCodeAt(0)}))`
const transfer = (call: string, fd: number, address: number, length: number) => `
  (i32.store (i32.const ${IOVEC}) (i32.const ${address}))
  (i32.store (i32.const ${IOVEC + 4}) (i32.const ${length}))
  (if (call ${call} (i32.const ${fd}) (i32.const ${IOVEC}) (i32.const 1) (i32.const ${COUNT}))
    (then unreachable))`

const serve = `
  (func $wait_spawned (param $pid i32) (result i32)
    (if (i32.le_s (local.get $pid) (i32.const 0)) (then (return (local.get $pid))))
    (if (call $wait_job (call $job_of (local.get $pid)) (i32.const 0) (i32.const ${RESULT}))
      (then unreachable))
    (i32.add
      (i32.mul (i32.load (i32.const ${RESULT})) (i32.const ${KIND_SCALE}))
      (i32.load (i32.const ${RESULT + 4}))))
  (func $wait_forked (param $pid i32) (result i32)
    (if (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $pid) (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${RESULT}))
      (then unreachable))
    (if (i32.ne (i32.load (i32.const ${RESULT + SI_CODE})) (i32.const ${SigchldCode.CLD_EXITED})) (then unreachable))
    (i32.load (i32.const ${RESULT + SI_STATUS})))
  (func $answer (result i32) (local $pid i32)
    (if ${isRequest(MemoryRequest.ANSWER)} (then (return (i32.const 0))))
    (if ${isRequest(MemoryRequest.SPAWN)}
      (then (return (call $wait_spawned (call $spawn (i32.const ${SPAWN}) (i32.const ${spawnRequest.byteLength}))))))
    (if ${isRequest(MemoryRequest.EXEC)}
      (then (return (call $exec (i32.const ${EXEC}) (i32.const ${execRequest.byteLength})))))
    (if (i32.eqz ${isRequest(MemoryRequest.FORK)}) (then unreachable))
    (local.set $pid (call $fork))
    (if (i32.eqz (local.get $pid)) (then (call $exit (i32.const 0)) unreachable))
    (if (i32.lt_s (local.get $pid) (i32.const 0)) (then (return (local.get $pid))))
    (call $wait_forked (local.get $pid)))
  (func $serve (local $result i32)
    (block $done
      (loop $next
        ${transfer("$read", 0, BYTE, 1)}
        (br_if $done (i32.eqz (i32.load (i32.const ${COUNT}))))
        (local.set $result (call $answer))
        (i32.store (i32.const ${RESULT}) (local.get $result))
        ${transfer("$write", 1, RESULT, 4)}
        (br $next))))`

const privateGuest = (started = "") => `(module ${imports}
  (memory (export "memory") ${PAGES} 16)
  ${requestData} ${fork(false)} ${serve}
  (func (export "${abi.exports.root}") ${started} (call $serve)))`
const answersFirst = `
  (i32.store (i32.const ${RESULT}) (i32.const 0))
  ${transfer("$write", 1, RESULT, 4)}`

/** The pass's threaded fixture has the guarded initializer the loader asks for. */
async function threadedGuest() {
  const file = new URL("../../../../crates/wafflify/tests/fixtures/threaded.wat", import.meta.url)
  const changes: readonly (readonly [RegExp, string])[] = [
    [/\(memory 2 16 shared\)/, `(memory ${PAGES} 16 shared)`],
    [/\(import "wafflify" "suspend".*\n/, `${imports}\n`],
    [/\(func \$fork [\s\S]*?32768\)\)\)/, `${fork(true)} ${serve}`],
    [
      /\(func \$main \(result i32\)\s+call \$fork\)/,
      "(func $main (result i32) (call $serve) i32.const 0)",
    ],
  ]
  let wat = await Bun.file(file).text()
  for (const [part, replacement] of changes) {
    if (!part.test(wat)) throw new Error(`The threaded fixture has no ${part}`)
    wat = wat.replace(part, () => replacement)
  }
  return wat
}

export type MemoryGuests = Readonly<Record<MemoryGuest, WafflifyResult>>

export async function buildMemoryGuests(): Promise<MemoryGuests> {
  const transform = await loadWafflify()
  const build = async (path: string, wat: string, profile: InterruptRewriteProfile) =>
    transform(await compileWat(path, wat), profile)
  const child = `(module (memory (export "memory") 1 1) (func (export "_start")))`
  return {
    [MemoryGuest.PRIVATE]: await build(
      MemoryGuest.PRIVATE,
      privateGuest(),
      InterruptProfile.Ordinary,
    ),
    [MemoryGuest.REPLACED]: await build(
      MemoryGuest.REPLACED,
      privateGuest(answersFirst),
      InterruptProfile.Ordinary,
    ),
    [MemoryGuest.MAIN_CALLS]: transform(
      threadedCaller(execRequest, false),
      InterruptProfile.Supervised,
    ),
    [MemoryGuest.SECOND_CALLS]: transform(
      threadedCaller(execRequest, true),
      InterruptProfile.Supervised,
    ),
    [MemoryGuest.THREADED]: await build(
      MemoryGuest.THREADED,
      await threadedGuest(),
      InterruptProfile.Supervised,
    ),
    [MemoryGuest.CHILD]: await build(MemoryGuest.CHILD, child, InterruptProfile.Ordinary),
  }
}
