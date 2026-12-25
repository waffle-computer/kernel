import type { Kernel } from "../core.ts"

/** Other files than those of `pipe` that are ends of pipes. */
interface Holder {
  /** Counts what each pipe has of them. */
  countEnds(readers: Int32Array, writers: Int32Array): void
}
/** Whoever checks the tables of `kernel` asks this one too, beside those that it knows already. */
export function alsoCount(kernel: Kernel, holder: Holder): void {
  const { onAudit } = kernel
  kernel.onAudit = (readers, writers) => {
    onAudit?.(readers, writers)
    holder.countEnds(readers, writers)
  }
}
