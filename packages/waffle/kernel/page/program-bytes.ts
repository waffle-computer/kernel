/**
 * The bytes of programs that can fork and whose copies for that may still have to be made from them, when a file of copies
 * can't be had. That is rare, and a program can be large. So nobody keeps the bytes of one that a package has installed: the
 * package brings them again. Those of any other program from outside are kept here, because its file can change or go while
 * it runs.
 */
import { unlessAborted } from "./own/aborts.ts"

export interface ProgramSource {
  /** What one of its files still has, if these are the same bytes. */
  readonly atHand: () => Promise<Uint8Array | undefined>
  /** The same bytes once more, from wherever they come. It may never settle. */
  readonly again: (signal: AbortSignal) => Promise<Uint8Array>
}
/** For bytes that have to be kept because their source goes. */
const LIMIT_MS = 45_000
/** Settles when the source may go. After `signal` no program forks any more, so nothing has to be kept. */
export type EndOffer = (signal: AbortSignal) => Promise<void>

export class ProgramBytes {
  /** By the number of the program. Two packages can have the same one. */
  private readonly sources = new Map<number, readonly ProgramSource[]>()
  private readonly kept = new Map<number, Uint8Array>()
  /** Programs that Workers have compiled, and that don't have all copies yet. */
  private readonly lacking = new Set<number>()
  constructor(private readonly limitMs = LIMIT_MS) {}

  /** A Worker has compiled this program, or got copies for it. Only the first message has the bytes. */
  heard(program: number, lacksCopies: boolean, bytes: Uint8Array | undefined): void {
    if (!lacksCopies) {
      this.lacking.delete(program)
      this.kept.delete(program)
      return
    }
    this.lacking.add(program)
    if (bytes && !this.sources.has(program)) this.kept.set(program, bytes)
  }
  /** Somebody can bring these bytes whenever they are needed. Answers how to end that, which keeps them if they may still be. */
  offer(program: number, source: ProgramSource): EndOffer {
    this.sources.set(program, this.sourcesOf(program).concat(source))
    this.kept.delete(program)
    return async (signal) => {
      const isLast = this.sourcesOf(program).length === 1
      // Its programs may still run, and so may copies of its file.
      const mayNeedThem = isLast && this.lacking.has(program) && !signal.aborted
      const bytes = mayNeedThem ? await this.bytesFrom(source, signal) : undefined
      this.withdraw(program, source)
      if (bytes && this.lacking.has(program) && !this.sources.has(program))
        this.kept.set(program, bytes)
    }
  }
  async bytesOf(program: number, signal: AbortSignal): Promise<Uint8Array> {
    const kept = this.kept.get(program)
    if (kept) return kept
    const [source] = this.sourcesOf(program)
    if (!source) throw new Error("the bytes of a program that wants to fork are gone")
    return broughtBy(source, signal)
  }
  /** Nobody hears of a failure here. A fork that needs them later fails, and says why. */
  private async bytesFrom(
    source: ProgramSource,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const either = AbortSignal.any([signal, AbortSignal.timeout(this.limitMs)])
    try {
      return await unlessAborted(broughtBy(source, either), either)
    } catch {
      return undefined
    }
  }
  private withdraw(program: number, source: ProgramSource): void {
    const others = this.sourcesOf(program).filter((other) => other !== source)
    if (others.length > 0) this.sources.set(program, others)
    else this.sources.delete(program)
  }
  private sourcesOf(program: number): readonly ProgramSource[] {
    return this.sources.get(program) ?? []
  }
}
const broughtBy = async (source: ProgramSource, signal: AbortSignal): Promise<Uint8Array> =>
  (await source.atHand()) ?? source.again(signal)
