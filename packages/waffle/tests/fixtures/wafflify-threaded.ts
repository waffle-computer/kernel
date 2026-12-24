import wabt from "wabt"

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
