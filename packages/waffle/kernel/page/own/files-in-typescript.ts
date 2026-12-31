/** Only the comparison page owns a TypeScript file store. */
import { Files, Volumes } from "../../core.ts"
import { PAGE_OWNER } from "../../tables/layout.ts"
import type { KernelLayout } from "../../tables/memory.ts"
import type { LastCalls } from "./last-calls.ts"
import type { PageFiles } from "../page-files.ts"

export class FilesInTypescript extends Files {
  readonly inRust = undefined
  readonly volumes = new Volumes(this)

  constructor(
    memory: SharedArrayBuffer,
    at: KernelLayout,
    readonly lastCalls: LastCalls,
  ) {
    super(memory, at, PAGE_OWNER + 1)
    this.lock.mayPark = false
  }

  override patient(work: () => number): Promise<number> {
    return super.patient(this.lastCalls.step(this.w, work))
  }

  isComputed(row: number): boolean {
    return this.paths.isComputed(row)
  }

  mayBeMapped(): boolean {
    return false
  }

  sourceOfOpen(handle: number): Int32Array | undefined {
    return this.sourceOf(this.inoOf(handle))
  }

  holdPending(row: number): number {
    const source = this.sourceOf(row)
    return source ? this.hold(row, source) : 0
  }

  mustBeWhole(): void {}

  override async reapLater(): Promise<void> {
    const isTooLate = this.lastCalls.waiting(this.w)
    const free = (): number => this.end()
    let last: number | undefined = 0
    while (this.mayReap && last !== undefined)
      last = await this.lock.whenTaken(free, undefined, () => isTooLate(false))
  }
}

/** For callbacks that only run on the comparison page. */
export function inTypeScript(files: PageFiles): FilesInTypescript {
  if (files.inRust) throw new Error("The page uses the Rust file store")
  return files
}
