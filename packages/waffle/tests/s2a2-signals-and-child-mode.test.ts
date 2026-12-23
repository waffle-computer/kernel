import { expect, test } from "bun:test"
import { forkImportSignatures } from "../../../tools/program-fork-wasm.ts"
import { rewriteInterrupts } from "../interrupt/rewriter.js"

test("Layer 3 forkImportSignatures matches interrupt rewriter runtime_proc ABI contract", () => {
  const textBytes = (value: string) => {
    const encoded = Array.from(new TextEncoder().encode(value))
    return [encoded.length].concat(encoded)
  }
  const section = (id: number, payload: readonly number[]) => [id, payload.length].concat(payload)
  const singleForkImportModule = (
    name: string,
    params: readonly number[],
    results: readonly number[],
  ) => {
    const typeSec = section(1, [1, 0x60, params.length].concat(params, [results.length], results))
    const importSec = section(2, [1].concat(textBytes("runtime_proc"), textBytes(name), [0, 0]))
    return new Uint8Array(
      [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].concat(typeSec, importSec),
    )
  }
  for (const [name, sig] of forkImportSignatures) {
    const valid = singleForkImportModule(name, sig.params, sig.results)
    expect(WebAssembly.validate(valid)).toBe(true)
    expect(() => rewriteInterrupts(valid)).not.toThrow()
    const wrongParams = sig.params.length === 0 ? [0x7f] : []
    const invalid = singleForkImportModule(name, wrongParams, sig.results)
    expect(WebAssembly.validate(invalid)).toBe(true)
    expect(() => rewriteInterrupts(invalid)).toThrow(/invalid runtime_proc/)
  }
})
