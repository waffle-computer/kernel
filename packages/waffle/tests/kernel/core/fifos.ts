/** FIFOs in the small kernels of `../world.ts`. TypeScript makes their calls in both versions. */
import { addFifoCalls } from "../../../kernel/core-ts/terminals/fifo-calls.ts"
import { Fifos } from "../../../kernel/core-ts/terminals/kernel/fifos.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"

export function addFifos({ calls, kernel }: Hand["world"]): void {
  const fifos = new Fifos(kernel)
  addFifoCalls(calls, fifos)
  const { onAudit } = kernel
  kernel.onAudit = (readers, writers) => {
    onAudit?.(readers, writers)
    fifos.countEnds(readers, writers)
  }
}
