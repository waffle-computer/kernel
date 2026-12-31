import { isOutOfStack } from "../../core/host-calls.ts"
import { answerOf, valueOf } from "../../core/reply.ts"
import { Answer, type RustCore } from "../../core.ts"
import { Condemned } from "../../tables/process.ts"
import { workerBuffers } from "../delivery/worker.ts"
import { tryStack } from "../stack.ts"
import { type Homes, lockWait, PartKeeper } from "./keeper.ts"
import { askDisk } from "./needs.ts"
import { PartRows } from "../../tables/part-rows.ts"
import { drive, type PartWait, type Steps } from "./steps.ts"

/** What a Worker with programs does with the bytes of mapped files, for `msync` and after a mapping has gone. */
export interface MappedStorage {
  /** After the exchange: what the part has goes to the file's pages, and to the disk where it has one. 0 or a positive errno. */
  save(caller: number, part: number): Steps<number>
  /**
   * After mappings have gone, by whatever way. It does at once what needs no wait, and hands on the rest. It is never about the process
   * that calls, which can end, and fails nothing for it.
   */
  sweep(): void
}

/** What `is_brought` takes for a save of the disk, see `SAVED` in core/src/needs.rs. */
const SAVED = 1n << 32n
const NOTHING_TO_WAIT_FOR = 0n

interface Saves {
  save_all(caller: number): bigint
  is_brought(caller: number, ticket: bigint): bigint
}

const storages = new WeakMap<RustCore, MappedStorage>()

/** All programs of this Worker share one. */
export function mappedStorage(core: RustCore, homes: Homes = workerBuffers(core)): MappedStorage {
  const storage = storages.get(core) ?? new WorkerStorage(core, homes)
  storages.set(core, storage)
  return storage
}

class WorkerStorage implements MappedStorage {
  private readonly rows: PartRows
  /** It stops only where it has to wait. */
  private readonly sweeper: PartKeeper<bigint>
  /** For a program, whose Worker others need too. */
  private readonly saver: PartKeeper<bigint>
  /** Parts that wait for something. */
  private readonly waiting = new Set<number>()
  private isPutOff = false

  constructor(
    private readonly core: RustCore,
    private readonly homes: Homes,
  ) {
    this.rows = new PartRows(core.modules.tables.buffer, core.around.at)
    const { rows } = this
    const owner = { core: () => core, rows, homes, needs: askDisk, isDisk: false }
    this.sweeper = new PartKeeper(owner)
    this.saver = new PartKeeper({ ...owner, givesTurns: true })
  }

  *save(caller: number, part: number): Steps<number> {
    // Another thread can unmap the file meanwhile. Then the part goes, but this call still has to wait for the disk.
    const hasDisk = this.rows.isInFirstVolume(part)
    const errno = yield* this.saver.save(part, caller)
    if (errno < 0) return -errno
    return hasDisk ? yield* this.onDisk(caller) : Answer.DONE
  }

  /** Its answer is the same for everybody who waits for that save. */
  private *onDisk(caller: number): Steps<number> {
    const calls = this.core.kernel as unknown as Saves
    let asked = calls.save_all(caller)
    while (asked === BigInt(Answer.BUSY)) {
      yield* lockWait(this.core)
      asked = calls.save_all(caller)
    }
    if (asked < 0n) return Number(-asked)
    if (asked === NOTHING_TO_WAIT_FOR) return Answer.DONE
    for (;;) {
      const reply = this.core.whole(() => calls.is_brought(caller, SAVED | asked))
      const answer = answerOf(reply)
      if (answer === Answer.NOT_YET) yield { seen: valueOf(reply) | 0 }
      else if (answer === Answer.BUSY) yield* lockWait(this.core)
      else return Math.abs(answer)
    }
  }

  sweep(): void {
    // One that breaks off in the middle would keep Busy.
    if (!hasStack()) return this.putOff()
    for (const part of this.rows.unmapped()) if (!this.waiting.has(part)) this.begin(part)
  }

  private begin(part: number): void {
    const steps = this.sweeper.retire(part)
    const first = steps.next()
    if (!first.done) this.finish(part, steps, first).catch(unlessStopped)
    else if (first.value !== Answer.DONE) this.rows.wakePage()
  }

  private async finish(
    part: number,
    steps: Steps<number, PartWait>,
    first: IteratorResult<PartWait, number>,
  ): Promise<void> {
    this.waiting.add(part)
    try {
      const driver = {
        request: (id: number) => this.homes.request(id),
        // A Worker that is told to stop hears it in its next call.
        isOver: () => false,
      }
      const errno = await drive(steps, driver, first)
      // The page tries again, and says what is wrong.
      if (errno !== Answer.DONE) this.rows.wakePage()
    } finally {
      this.waiting.delete(part)
    }
  }

  private putOff(): void {
    if (this.isPutOff) return
    this.isPutOff = true
    setTimeout(() => {
      this.isPutOff = false
      this.sweep()
    }, 0)
  }
}

/** A Worker that was told to stop has nothing more to do, and leaves the rest to the page. */
function unlessStopped(error: unknown): void {
  if (!(error instanceof Condemned)) throw error
}

function hasStack(): boolean {
  try {
    tryStack()
    return true
  } catch (error) {
    if (!isOutOfStack(error)) throw error
    return false
  }
}
