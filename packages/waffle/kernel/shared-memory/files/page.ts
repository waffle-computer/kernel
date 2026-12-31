import { BLOCK } from "../../abi/calls.ts"
import type { RustCore } from "../../core.ts"
import type { Unfinished } from "../../worker/task/unfinished.ts"
import type { PageCore } from "../../core/page.ts"
import type { LocalBuffers, Patience, Publish } from "./contract.ts"
import { FileImports } from "./imports.ts"
import { FileParts } from "./parts.ts"

/** Once, when the page has its buffers. Each instance of the core gets its own, also a later one. */
export function serveFiles(
  page: PageCore,
  buffers: LocalBuffers,
  publishFor: (core: RustCore) => Publish,
): void {
  page.serveParts((core) => {
    const parts = new FileParts(core, buffers, publishFor(core), new PagePatience(page, core))
    core.mapped = parts
    return new FileImports(parts)
  })
}

/** The page never sleeps. It makes its step again until nothing has to wait, and that looks here again. */
class PagePatience implements Patience {
  /** Of the question that this very look has asked. */
  private isAsked = false
  constructor(
    private readonly page: PageCore,
    private readonly core: RustCore,
  ) {}

  ask({ waiter }: Unfinished, asked: number): number {
    // It has got further since the last question, so the kernel counts from the start.
    if (asked === 0) this.core.fileOver(waiter)
    const answer = this.page.askFor(waiter)
    this.isAsked = answer === BLOCK
    return this.isAsked ? 0 : answer
  }
  /** The next look asks the kernel again, which then knows the answer. */
  brought(): number {
    const { isAsked } = this
    this.isAsked = false
    return isAsked ? BLOCK : 0
  }
  /** The page says so itself, once for all calls of a step. */
  over(): void {}
  seen(): number {
    return 0
  }
  rest(): void {}
  wake(): void {}
  awaitLock(): void {
    this.core.around.awaitLock()
  }
}
