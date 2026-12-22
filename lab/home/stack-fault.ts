/** An out-of-bounds store at a chosen depth of the stack, on the Worker's own stack or on one made by JSPI. */
import { Jspi } from "../abi/placement.ts"

const I32 = 0x7f
const STEP = 16
const PAGE = 65536
const section = (id: number, body: readonly number[]): number[] => [id, body.length].concat(body)
/** `f(at)` stores at `at` and calls itself with `at - 16`, so it leaves the memory after `at / 16` calls. */
function faulter(): WebAssembly.Module {
  const code = [0, 0x20, 0, 0x41, 0, 0x36, 2, 0, 0x20, 0, 0x41, STEP, 0x6b, 0x10, 0, 0x20, 0, 0x6a, 0x0b]
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [1, 0x60, 1, I32, 1, I32]),
    section(3, [1, 0]),
    section(5, [1, 0, 64]),
    section(7, [1, 1, 0x66, 0, 0]),
    section(10, [1, code.length].concat(code)),
  )))
}
export async function stackFault(depth: number, jspi: boolean): Promise<string> {
  if (depth * STEP >= 64 * PAGE) throw new RangeError("too deep for the memory")
  const f = new WebAssembly.Instance(faulter()).exports.f as (at: number) => number
  try {
    if (jspi) await Jspi.promising(f)(depth * STEP)
    else f(depth * STEP)
    return "returned"
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`
  }
}
