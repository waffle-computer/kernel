import wabt from "wabt"

/** Compile a WAT guest, which may use shared memory, bulk memory and exceptions. */
export async function compileWat(name: string, wat: string): Promise<Uint8Array<ArrayBuffer>> {
  const compiler = await wabt()
  const parsed = compiler.parseWat(name, wat, {
    threads: true,
    bulk_memory: true,
    exceptions: true,
  })
  try {
    return new Uint8Array(parsed.toBinary({ log: false }).buffer.slice(0))
  } finally {
    parsed.destroy()
  }
}
