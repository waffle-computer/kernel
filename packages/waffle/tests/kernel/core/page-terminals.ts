/** The terminals of the page in a small kernel, made and used by the core that it has: Rust or TypeScript. */
import { FILE_ACCESS } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { PageCore } from "../../../kernel/core/page.ts"
import { TerminalsInRust } from "../../../kernel/core/terminals-in-rust.ts"
import type { Tables } from "../../../kernel/terminals/screen.ts"
import type { Kernel } from "../core.ts"
import { terminalsOf } from "./with-terminals.ts"

const READ_WRITE = 3 << FILE_ACCESS

/** What the page has in Rust, in a kernel that has its core in Rust. */
interface InRust {
  readonly core: RustCore
  readonly terminals: Tables
}
const known = new WeakMap<Kernel, InRust>()
function inRust(kernel: Kernel): InRust | undefined {
  const { core } = kernel
  if (!(core instanceof RustCore)) return undefined
  const seen = known.get(kernel)
  if (seen) return seen
  const fail = (error: unknown): never => {
    throw error
  }
  const page = new PageCore(kernel, core.modules, fail, () => core)
  const made = { core, terminals: new TerminalsInRust(page, terminalsOf(kernel)) }
  known.set(kernel, made)
  return made
}
/** What the page does with its terminals at any time, in the core that this kernel has. */
export const pageSide = (kernel: Kernel): Tables => inRust(kernel)?.terminals ?? terminalsOf(kernel)
/** Two changes, as the page makes them: a terminal, and then a descriptor for the side that programs have. */
export function makeForPage(kernel: Kernel, slot: number): number {
  const rust = inRust(kernel)?.core
  const terminals = terminalsOf(kernel)
  const made = rust
    ? rust.makeTerminal(24, 80, 0)
    : kernel.update(() => terminals.createForPage(24, 80, 0, false))
  if (made < 0) return made
  return rust
    ? rust.openSide(slot, made, 0)
    : kernel.update(() => terminals.open(slot, made, READ_WRITE, 0, true))
}
