import { DEADLINE_LATE, hostTimer, withDeadline, type StartTimer } from "./deadline.js"
import {
  programStage,
  programTime,
  storeError,
  type AdmittedEntry,
  type AdmittedModuleStore,
  type AdmittedSource,
} from "./admitted-store.js"

const LookupResult = { Hit: "hit", Miss: "miss", Late: "late" } as const

export interface StoredProgram {
  readonly entry: AdmittedEntry
  /** The whole body, not checked yet. */
  readonly bytes: Uint8Array<ArrayBuffer>
}

/**
 * Reads the program one start needs from the store. The browser's own storage can take seconds to
 * answer on a slow disk, so a start waits `store.waitMs` at most and then prepares the program itself.
 * A later answer is dropped, and until it comes no other start waits either.
 */
export class StoreLookup {
  private unanswered = 0

  constructor(
    private readonly store: AdmittedModuleStore,
    private readonly startTimer: StartTimer = hostTimer,
  ) {}

  async read(source: AdmittedSource, length: number): Promise<StoredProgram | undefined> {
    const waitMs = this.store.waitMs(length)
    if (waitMs === 0 || this.unanswered > 0) return undefined
    const start = programTime()
    const abandoned = new AbortController()
    const answer = this.answer(source, abandoned.signal, start)
    const program = await withDeadline(answer, waitMs, this.startTimer)
    if (program !== DEADLINE_LATE) {
      const result = program ? LookupResult.Hit : LookupResult.Miss
      programStage("store-open", start, { bytes: 0, result })
      return program
    }
    abandoned.abort()
    this.unanswered += 1
    void answer.then(() => (this.unanswered -= 1))
    programStage("store-open", start, { bytes: 0, result: LookupResult.Late })
    return undefined
  }

  /** Never rejects: a failed lookup is a miss. */
  private async answer(
    source: AdmittedSource,
    abandoned: AbortSignal,
    start: number | undefined,
  ): Promise<StoredProgram | undefined> {
    try {
      const entry = await this.store.open(source)
      if (!entry) return undefined
      if (abandoned.aborted) {
        await entry.response.body?.cancel()
        return undefined
      }
      return { entry, bytes: new Uint8Array(await entry.response.arrayBuffer()) }
    } catch (error) {
      storeError("open", start, error)
      return undefined
    }
  }
}
