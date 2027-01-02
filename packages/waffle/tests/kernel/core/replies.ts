/**
 * Two numbers in one, for tests that hand an answer of the kernel around before they look at it. The product reads the second number at
 * once, see `forJavaScript` in `scripts/kernel-module.ts`, and so does `inOne`: it calls the same functions.
 */
import { WIDE } from "../../../kernel/abi/module-shape.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import type { Offers } from "../../../kernel/core/host-calls.ts"
import { longOf } from "../../../kernel/core/reply.ts"

type Call = (...given: unknown[]) => number

/** What the kernel of `core` offers. A call with two numbers, or with a long one, answers both halves together. */
export function inOne(core: Pick<RustCore, "kernel" | "more">): WebAssembly.Exports {
  const { kernel } = core
  const names = Object.keys(kernel).filter((name) => WIDE + name in kernel)
  const joined = names.map((name) => {
    const call = kernel[name] as unknown as Call
    return [name, (...given: unknown[]): bigint => longOf(call(...given), core.more)] as const
  })
  return { ...kernel, ...(Object.fromEntries(joined) as unknown as WebAssembly.Exports) }
}
const HALF = 32n
export const answerOf = (reply: bigint): number => Number(reply >> HALF)
export const valueOf = (reply: bigint): number => Number(BigInt.asUintN(Number(HALF), reply))

/** The name by which another module has this call of the kernel. One that answers with an i64 has a second one, for JavaScript. */
export const nameForWasm = (kernel: Offers, name: string): string =>
  WIDE + name in kernel ? WIDE + name : name
