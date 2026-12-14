import wabt from "wabt"

export async function threadedForkSource(
  direct = false,
  returnBoundary = false,
): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt()
  const file = new URL("../../../../crates/wafflify/tests/fixtures/threaded.wat", import.meta.url)
  let source = await Bun.file(file).text()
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
  const parsed = compiler.parseWat("threaded.wat", wat, { threads: true })
  try {
    return new Uint8Array(parsed.toBinary({}).buffer)
  } finally {
    parsed.destroy()
  }
}
