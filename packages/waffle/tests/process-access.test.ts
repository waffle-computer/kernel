import { expect, test } from "bun:test"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js"
import { rewriteInterrupts } from "../interrupt/rewriter.js"

const encoder = new TextEncoder()

function execAccessWasmBytes(options?: {
  readonly imports?: readonly {
    name: string
    params: readonly number[]
    results: readonly number[]
  }[]
}): Uint8Array {
  const specs = options?.imports ?? [
    { name: "exec_access", params: [0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] },
    { name: "interrupted", params: [], results: [0x7f] },
    { name: "getpid", params: [], results: [0x7f] },
  ]
  const encodeStr = (text: string): number[] => {
    const bytes = Array.from(encoder.encode(text))
    return [bytes.length].concat(bytes)
  }
  const section = (id: number, body: readonly number[]): number[] => [id, body.length].concat(body)
  const types = [specs.length].concat(
    specs.flatMap((s) => [0x60, s.params.length].concat(s.params, [s.results.length], s.results)),
  )
  const imports = [specs.length].concat(
    specs.flatMap((s, idx) => encodeStr("runtime_proc").concat(encodeStr(s.name), [0, idx])),
  )
  const exports = [specs.length].concat(
    specs.flatMap((s, idx) => encodeStr(s.name).concat([0, idx])),
  )
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, types),
      section(2, imports),
      section(7, exports),
    ),
  )
}

test("rewriter and static ABI validator admit exact runtime_proc.exec_access and reject legacy access_* imports", () => {
  const valid = execAccessWasmBytes({
    imports: [{ name: "exec_access", params: [0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] }],
  })
  expect(() => rewriteInterrupts(valid)).not.toThrow()

  const legacyCases = [
    execAccessWasmBytes({
      imports: [{ name: "access_start", params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] }],
    }),
    execAccessWasmBytes({
      imports: [{ name: "access_take", params: [0x7f], results: [0x7f] }],
    }),
    execAccessWasmBytes({
      imports: [{ name: "access_cancel", params: [0x7f], results: [0x7f] }],
    }),
    execAccessWasmBytes({
      imports: [{ name: "exec_access", params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] }],
    }),
  ]
  for (const bytes of legacyCases) {
    expect(inspectDefaultLauncherAbi(bytes, { rewritten: false }).valid).toBe(false)
    expect(() => rewriteInterrupts(bytes)).toThrow(WebAssembly.CompileError)
  }
})
