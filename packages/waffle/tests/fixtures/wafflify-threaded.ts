import wabt from "wabt"
import { SLEEP_YIELD_RC } from "../../core/control/sleep.js"
import { WasmSleepImport } from "../../memory/wasm-format.js"

async function threadedWat(): Promise<string> {
  const file = new URL("../../../../crates/wafflify/tests/fixtures/threaded.wat", import.meta.url)
  return Bun.file(file).text()
}

async function assemble(wat: string): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt()
  const parsed = compiler.parseWat("threaded.wat", wat, { threads: true })
  try {
    return new Uint8Array(parsed.toBinary({}).buffer)
  } finally {
    parsed.destroy()
  }
}

export async function threadedForkSource(
  direct = false,
  returnBoundary = false,
): Promise<Uint8Array<ArrayBuffer>> {
  let source = await threadedWat()
  if (returnBoundary) {
    source = source
      .replace(
        "(global $sp",
        '(import "runtime_proc" "fork_resume" (func $resume (result i32))) (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32))) (global $sp',
      )
      .replace(
        "    (call $finish)",
        "    (if (i32.eqz (call $resume)) (then (call $exit (i32.const 0)) unreachable)) (call $finish)",
      )
  }
  const wat = direct
    ? source.replace("call_indirect (type $routine)", "drop call $routine")
    : source
  return assemble(wat)
}

/** The threaded program with so much data and zeroed memory that its start function moves them with a call. */
export async function threadedLongStartSource(): Promise<Uint8Array<ArrayBuffer>> {
  const start = (address: number, length: number) =>
    new RegExp(String.raw`i32\.const ${address}\s+i32\.const 0\s+i32\.const ${length}\s`)
  const source = await threadedWat()
  return assemble(
    source
      .replace("abcd", "abcd".repeat(500))
      .replace(start(65536, 4), "i32.const 66000 i32.const 0 i32.const 2000 ")
      .replace(start(65616, 64), "i32.const 71000 i32.const 0 i32.const 5000 "),
  )
}

/** The threaded program with libc's sleeping `read` as its main. It writes a `?` prompt, reads a
 * line and exits with the line's first byte. */
export async function threadedSleepReadSource(): Promise<Uint8Array<ArrayBuffer>> {
  const imports = `(import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "${WasmSleepImport.READ}" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func $reserve (param i32 i32) (result i32)))
    (import "runtime_proc" "${WasmSleepImport.RESUME}" (func $resume (result i32)))
    (global $sp`
  const main = `(func $main (result i32) (local $rc i32)
    (i32.store (i32.const 256) (i32.const 512))
    (i32.store (i32.const 260) (i32.const 1))
    (i32.store8 (i32.const 512) (i32.const 63))
    (if (call $write (i32.const 1) (i32.const 256) (i32.const 1) (i32.const 280)) (then unreachable))
    (i32.store (i32.const 260) (i32.const 8))
    (loop $retry
      (local.set $rc (call $read (i32.const 0) (i32.const 256) (i32.const 1) (i32.const 280)))
      (if (i32.eqz (local.get $rc)) (then (call $exit (i32.load8_u (i32.const 512)))))
      (if (i32.ne (local.get $rc) (i32.const ${SLEEP_YIELD_RC})) (then unreachable))
      (if (call $reserve (i32.const 1024) (i32.const 32768)) (then unreachable))
      (drop (call $suspend (i32.const 1024) (i32.const 32768)))
      (if (call $resume) (then unreachable))
      (br $retry))
    unreachable)`
  const source = await threadedWat()
  return assemble(
    source
      .replace("(global $sp", () => imports)
      .replace(/\(func \$main \(result i32\)\s+call \$fork\)/, () => main),
  )
}
