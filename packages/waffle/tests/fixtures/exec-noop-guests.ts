import { compileWat } from "./preview1-runtime.js"

/** Exits with status 0 at once. */
export const NOOP_EXIT = await compileWat(
  "exec-noop-exit.wat",
  `(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 2) (func (export "_start") (call $exit (i32.const 0))))`,
)

/** Runs `target` with no arguments of its own. It gets the caller's descriptors. */
const execRequest = (target: string) =>
  JSON.stringify({
    executable: target,
    argv: [target],
    env: {},
    cwd: "/",
    fds: [],
    exactDescriptors: true,
  })

/** Execs `target` in place. */
export function execCaller(target: string): Promise<Uint8Array> {
  const request = execRequest(target)
  return compileWat(
    "exec-noop-caller.wat",
    `(module (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (memory (export "memory") 1 2)
      (data (i32.const 64) "${request.replaceAll('"', "\\22")}")
      (func (export "_start")
        (drop (call $exec (i32.const 64) (i32.const ${request.length})))
        unreachable))`,
  )
}
