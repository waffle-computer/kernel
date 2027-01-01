import { Answer } from "../../core/shared-numbers.ts"
import type { FileCore } from "./contract.ts"

/** What the kernel keeps at the start of the stage between two steps. Only the kernel knows what it means. */
const STATE_BYTES = 64
/** `Resize` in `crates/kernel/abi/src/mappings.rs`. */
const Action = { Begin: 1, Continue: 2, Ready: 3, Abandon: 4 } as const
/**
 * `Progress` there. A step with others behind it answers `More`, and more than that once a shorter length of the file is there for all
 * to see: `Shorter` for one in between, and `Published` for the last one.
 */
const Progress = { More: 1, Published: 3 } as const

/**
 * A file gets another length where programs have mapped it. The kernel does that in steps, because each of them can have one part
 * at most. For a write behind the end, they get the gap in front of it ready. The first step comes directly after the call that has
 * asked for them. Others can use the stage between two of them.
 */
export class SteppedResize {
  private readonly state = new Uint8Array(STATE_BYTES)
  private action: number = Action.Begin
  /** The file may have pages that it needs only when this goes on. */
  private isOpen = false
  /**
   * Others see a shorter length already. They can go on from that, so the call must not begin again. It has to make its other steps,
   * however long that takes.
   */
  isPublished = false
  /** The file has the length that the call wants. What is behind its end is left to clear, and every growth clears that too. */
  private isWhole = false

  constructor(
    private readonly core: FileCore,
    private readonly caller: number,
    private readonly fd: number,
  ) {}

  /** Makes a step once, as an attempt of `FileParts.through`. Above 0 when others have to follow, and 0 after the last one. */
  readonly step = (): number => {
    const answer = this.action === Action.Begin ? this.call(this.action) : this.goOn(this.action)
    if (answer < 0) {
      // With an errno the kernel has given back what it took. With anything else it has done nothing.
      if (answer > Answer.NOT_YET) this.isOpen = false
      return answer
    }
    // Before the bytes of the part change, because that uses the stage too.
    this.state.set(this.core.stage.subarray(0, STATE_BYTES))
    this.action = Action.Continue
    this.isOpen = true
    this.isPublished ||= answer > Progress.More
    this.isWhole ||= answer === Progress.Published
    return answer
  }
  /**
   * Nothing but the clearing is left, and the kernel hasn't refused that. When a part or the disk fails now, the call has done what it was
   * asked for.
   */
  get hasLength(): boolean {
    return this.isWhole && this.isOpen
  }
  /** Directly before each attempt of the write whose gap is ready. That puts its bytes on the stage only after this. */
  ready(): number {
    return this.goOn(Action.Ready)
  }
  /** Somebody has changed the file, and the write has asked for the steps again. */
  beginAgain(): void {
    this.action = Action.Begin
  }
  /** The new length is there, and the kernel has let go of the file. */
  end(): void {
    this.isOpen = false
  }
  /** The call ends in another way. What the kernel has for it behind the end of the file goes, and no length changes. On the page this throws `LockTaken` while somebody has the lock, and then it has to come again. */
  abandon(): void {
    while (this.isOpen) {
      const answer = this.goOn(Action.Abandon)
      if (answer === Answer.BUSY) this.core.around.awaitLock()
      else this.isOpen = false
    }
  }

  private goOn(action: number): number {
    this.core.stage.set(this.state)
    return this.call(action)
  }
  private call(action: number): number {
    const { mapping_resize } = this.core.kernel as unknown as {
      mapping_resize(caller: number, fd: number, action: number): number
    }
    return this.core.whole(() => mapping_resize(this.caller, this.fd, action))
  }
}
