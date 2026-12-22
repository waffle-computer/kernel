import { RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { InterruptProfile } from "../../core/interrupt-profile.js"
import { ContinuationAbi as abi } from "../../interrupt/continuation-abi.js"
import { loadWafflify, type WafflifyResult } from "../../interrupt/wafflify-prepare.js"
import { WaitIdOptions, WaitIdType } from "../../proc/types.js"
import { PAGE_BYTES } from "../../memory/wasm-pages.js"
import { FORKED_CHILD_STATUS } from "./first-fork-protocol.js"
import { compileWat } from "./preview1-runtime.js"

const ARENA_PAGE = 1
const PAGES = ARENA_PAGE + abi.static_arena.bytes / PAGE_BYTES
const RESULT = 4096
/** Where `waitid` writes the child's status in its result. */
const SI_STATUS = 8

/**
 * Forks once. The parent exits with the child's status, or with the errno its `fork` got. Each
 * `variant` is a module of its own, so it needs a rewind companion of its own.
 */
export async function buildFirstForkGuest(variant: number): Promise<WafflifyResult> {
  const { host_module: proc, intrinsic_module: intrinsic, ...forkImport } = abi.imports
  const wat = `(module
    (import "${intrinsic}" "${forkImport.suspend}" (func $suspend (param i32 i32) (result i32)))
    (import "${proc}" "${forkImport.fork_reserve}" (func $reserve (result i32)))
    (import "${proc}" "${forkImport.fork_resume}" (func $resume (result i32)))
    (import "${proc}" "signal" (func $signal (param i32 i32) (result i32)))
    (import "${proc}" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") ${PAGES} 16)
    (data (i32.const 0) "${variant}")
    (func $fork (result i32) (local $result i32)
      (local.set $result (call $reserve))
      (if (local.get $result) (then (return (local.get $result))))
      (drop (call $signal (i32.const 0) (i32.const ${RuntimeSignalMode.CRITICAL_ENTER})))
      (drop (call $suspend
        (i32.const ${ARENA_PAGE * PAGE_BYTES}) (i32.const ${abi.static_arena.bytes})))
      (local.set $result (call $resume))
      (drop (call $signal (i32.const 0) (i32.const ${RuntimeSignalMode.CRITICAL_EXIT})))
      (local.get $result))
    (func (export "${abi.exports.root}") (local $pid i32)
      (local.set $pid (call $fork))
      (if (i32.lt_s (local.get $pid) (i32.const 0))
        (then (call $exit (i32.sub (i32.const 0) (local.get $pid)))))
      (if (i32.eqz (local.get $pid)) (then (call $exit (i32.const ${FORKED_CHILD_STATUS}))))
      (if (call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $pid)
          (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${RESULT}))
        (then unreachable))
      (call $exit (i32.load (i32.const ${RESULT + SI_STATUS})))))`
  const prepare = await loadWafflify()
  return prepare(await compileWat(`first-fork-${variant}.wat`, wat), InterruptProfile.Ordinary)
}
