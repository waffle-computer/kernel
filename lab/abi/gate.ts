/**
 * A Wasm function in front of a waiting import. It calls a plain import first, and the suspending one
 * only when that answered `SLOW`. So a call that need not wait costs a plain call, and a loop check
 * may run where the engine allows no suspension, such as an export that the host calls directly.
 */
export const SLOW = -0x10002

const I32 = 0x7f
const LOCAL_GET = 0x20
const LOCAL_TEE = 0x22
const CALL = 0x10
const PLAIN = 0
const SUSPENDING = 1

function signed(value: number): number[] {
  const bytes: number[] = []
  for (;;) {
    const byte = value & 0x7f
    value >>= 7
    const done = (value === 0 && !(byte & 0x40)) || (value === -1 && (byte & 0x40) !== 0)
    bytes.push(done ? byte : byte | 0x80)
    if (done) return bytes
  }
}
const section = (id: number, body: readonly number[]): number[] => [id, body.length].concat(body)

function gateModule(arity: number): WebAssembly.Module {
  const params = Array.from({ length: arity }, () => I32)
  const args = params.flatMap((_, i) => [LOCAL_GET, i])
  const code = [1, 1, I32].concat(
    args, [CALL, PLAIN, LOCAL_TEE, arity, 0x41], signed(SLOW), [0x47, 0x04, 0x40, LOCAL_GET, arity, 0x0f, 0x0b], args, [CALL, SUSPENDING, 0x0b],
  )
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [1, 0x60, arity].concat(params, [1, I32])),
    section(2, [2, 1, 0x67, 1, 0x70, 0, 0, 1, 0x67, 1, 0x73, 0, 0]),
    section(3, [1, 0]),
    section(7, [1, 1, 0x66, 0, 2]),
    section(10, [1, code.length].concat(code)),
  )))
}
const modules: (WebAssembly.Module | undefined)[] = []

export function gate(arity: number, plain: WebAssembly.ImportValue, suspending: WebAssembly.ImportValue): WebAssembly.ImportValue {
  const module = (modules[arity] ??= gateModule(arity))
  return new WebAssembly.Instance(module, { g: { p: plain, s: suspending } }).exports.f as WebAssembly.ImportValue
}
