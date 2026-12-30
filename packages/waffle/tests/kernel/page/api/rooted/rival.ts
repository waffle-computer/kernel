/** A program that changes the tree while the page works in it. It runs in the page's own thread, so nothing is left to chance. */
import { expect } from "bun:test"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { holderOf } from "../../../lock-keeper.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import type { Someone } from "../../beside.ts"

/** Calls `act` whenever the lock is free for others: before every step of the page, and each time that a step takes it. */
export function betweenHolds(files: PageFiles, act: (gap: number) => void): () => void {
  const patient = files.patient.bind(files)
  let gap = 0
  let isActing = false
  const letOthers = (): void => {
    if (isActing || holderOf(files) !== 0) return
    isActing = true
    act(gap++)
    isActing = false
  }
  files.patient = (work) =>
    patient(() => {
      letOthers()
      return work()
    })
  if (files.inRust) return () => void (files.patient = patient)
  const begin = files.begin.bind(files)
  files.begin = () => {
    letOthers()
    begin()
  }
  return () => void Object.assign(files, { begin, patient })
}

/** A directory that has a link in its place from time to time. */
export class Swapped {
  isLink = false
  constructor(
    private readonly program: Someone,
    private readonly path: string,
    private readonly target: string,
  ) {}
  private get aside(): string {
    return `${this.path}.aside`
  }
  swap(): void {
    const { aside, isLink, program, path, target } = this
    const steps = isLink
      ? [program.unlink(path), program.rename(aside, path)]
      : [program.rename(path, aside), program.symlink(target, path)]
    // The page may have removed what had the name.
    for (const errno of steps) expect([0, -StoreErrno.NOENT]).toContain(errno)
    this.isLink = !isLink
  }
  /** The directory has its name again. */
  end(): void {
    if (this.isLink) this.swap()
  }
}

/** When a swap happens, by the number of the gap. */
export type Plan = (gap: number) => boolean
/** Once at every gap, there and back at every gap, and all the time. */
export function plansFor(gaps: number): readonly (readonly [string, Plan])[] {
  const all = Array.from({ length: gaps }, (_, i) => i)
  const once = all.map((at) => [`at ${at}`, (gap: number) => gap === at] as const)
  const back = all.map(
    (at) => [`for ${at}`, (gap: number) => gap === at || gap === at + 1] as const,
  )
  const always = [
    ["always", () => true],
    ["always but the first", (gap: number) => gap > 0],
  ] as const
  return [...once, ...back, ...always]
}
