/** A program that changes the tree while the page works in it. It runs in the page's own thread, so nothing is left to chance. */
import { expect } from "bun:test"
import { type Files, ROOT_INO, StoreErrno, USER } from "../../../core.ts"

/** Calls `act` whenever the lock is free for others: before every step of the page, and each time that a step takes it. */
export function betweenHolds(files: Files, act: (gap: number) => void): () => void {
  const begin = files.begin.bind(files)
  const patient = files.patient.bind(files)
  let gap = 0
  let isActing = false
  const letOthers = (): void => {
    if (isActing || files.lock.held()) return
    isActing = true
    act(gap++)
    isActing = false
  }
  files.begin = () => {
    letOthers()
    begin()
  }
  files.patient = (work) =>
    patient(() => {
      letOthers()
      return work()
    })
  return () => void Object.assign(files, { begin, patient })
}

/** A directory that has a link in its place from time to time. */
export class Swapped {
  isLink = false
  constructor(
    private readonly others: Files,
    private readonly path: string,
    private readonly target: string,
  ) {}
  private get aside(): string {
    return `${this.path}.aside`
  }
  swap(): void {
    const { aside, isLink, others, path, target } = this
    others.actFor(USER, USER)
    const steps = isLink
      ? [others.unlink(ROOT_INO, path), others.rename(ROOT_INO, aside, ROOT_INO, path)]
      : [others.rename(ROOT_INO, path, ROOT_INO, aside), others.symlink(target, ROOT_INO, path)]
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
