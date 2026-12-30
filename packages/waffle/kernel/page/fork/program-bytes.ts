/**
 * The bytes of programs that can fork and whose copies for that may still have to be made from them, when a file of copies
 * can't be had. That is rare, and a program can be large. So nobody keeps the bytes of one that a package has installed: the
 * package brings them again. Those of any other program from outside are kept here, because its file can change or go while
 * it runs.
 */
import { untilAborted } from "../../late/aborts.ts"

export interface ProgramSource {
  /** What one of its files still has, if these are the same bytes. */
  readonly atHand: () => Promise<Uint8Array | undefined>
  /** The same bytes once more, from wherever they come. It may never settle. */
  readonly again: (signal: AbortSignal) => Promise<Uint8Array>
  /** From this moment on nobody asks for them `again`, and whoever waits for that gives up. */
  readonly leaving: AbortSignal
}
/** Its files may go once this has settled. It waits for no server. */
export type EndOffer = () => Promise<void>

export class ProgramBytes {
  /** By the number of the program. Two packages can have the same one. */
  private readonly sources = new Map<number, readonly ProgramSource[]>()
  private readonly kept = new Map<number, Uint8Array>()
  /** Programs that Workers have compiled, and that don't have all copies yet. */
  private readonly lacking = new Set<number>()

  /** A Worker has compiled this program, or got copies for it. Only the first message has the bytes. */
  heard(program: number, lacksCopies: boolean, bytes: Uint8Array | undefined): void {
    if (!lacksCopies) {
      this.lacking.delete(program)
      this.kept.delete(program)
      return
    }
    this.lacking.add(program)
    if (bytes && this.mustKeep(program)) this.kept.set(program, bytes)
  }
  /**
   * Somebody can bring these bytes whenever they are needed. Answers how to end that. When all others are leaving too, the
   * bytes are kept if its file still has them, because its programs may still run, and so may copies of the file.
   */
  offer(program: number, source: ProgramSource): EndOffer {
    this.sources.set(program, this.sourcesOf(program).concat(source))
    this.kept.delete(program)
    return async () => {
      const wanted = this.mustKeep(program, source)
      const bytes = wanted ? await source.atHand().catch(() => undefined) : undefined
      // In one step with the end of the offer, so that a fork always finds one of the two.
      if (bytes && this.mustKeep(program, source)) this.kept.set(program, bytes)
      this.withdraw(program, source)
    }
  }
  /**
   * Undefined when nobody needs them any more. A Worker that was busy can ask after another one has made all copies, and has
   * those before it hears an answer.
   */
  async bytesOf(program: number, signal: AbortSignal): Promise<Uint8Array | undefined> {
    if (!this.lacking.has(program)) return undefined
    const sources = this.sourcesOf(program)
    // A file that is gone by the time it is read has left its bytes here.
    const bytes = this.kept.get(program) ?? (await fromFiles(sources)) ?? this.kept.get(program)
    if (bytes) return bytes
    try {
      return await broughtAgain(sources, signal)
    } catch (error) {
      if (signal.aborted || !this.hasMore(program, sources)) throw error
      return this.bytesOf(program, signal)
    }
  }
  /** Whether a fork may need the bytes, and nobody but `leaving` could bring them later. */
  private mustKeep(program: number, leaving?: ProgramSource): boolean {
    if (!this.lacking.has(program) || this.kept.has(program)) return false
    const others = this.sourcesOf(program).filter((other) => other !== leaving)
    return others.every((other) => other.leaving.aborted)
  }
  private withdraw(program: number, source: ProgramSource): void {
    const others = this.sourcesOf(program).filter((other) => other !== source)
    if (others.length > 0) this.sources.set(program, others)
    else this.sources.delete(program)
  }
  /** Whether the bytes are here by now, or somebody has come who was not among those `asked`. */
  private hasMore(program: number, asked: readonly ProgramSource[]): boolean {
    return this.kept.has(program) || this.sourcesOf(program).some((one) => !asked.includes(one))
  }
  private sourcesOf(program: number): readonly ProgramSource[] {
    return this.sources.get(program) ?? []
  }
}
async function fromFiles(sources: readonly ProgramSource[]): Promise<Uint8Array | undefined> {
  for (const { atHand } of sources) {
    // A package may still have what can't be read here.
    const bytes = await atHand().catch(() => undefined)
    if (bytes) return bytes
  }
  return undefined
}
/** From the first package that can. Fails with what the last one said. */
async function broughtAgain(
  sources: readonly ProgramSource[],
  signal: AbortSignal,
): Promise<Uint8Array> {
  let failure: unknown = new Error(
    "the file of a program that wants to fork was changed or deleted, and no package can bring it again",
  )
  // Each may have left while the ones before it were asked.
  for (const { again, leaving } of sources) {
    signal.throwIfAborted()
    if (leaving.aborted) continue
    try {
      return await untilAborted([signal, leaving], again)
    } catch (error) {
      failure = error
    }
  }
  throw failure
}
