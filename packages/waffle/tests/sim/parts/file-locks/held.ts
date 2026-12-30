/** Which locks a program has, byte by byte, by what the manual pages say of the calls that it has made. */
import { LockKind, LockMode } from "../../../../kernel/tables/file-locks.ts"
import { FILES, LAST_BYTE, type Request } from "./plan.ts"

type Modes = readonly (readonly LockMode[])[]
const BYTES = LAST_BYTE + 1
const NOTHING: Modes = Array.from({ length: FILES }, () =>
  Array.from({ length: BYTES }, () => LockMode.NONE),
)

export class Held {
  constructor(
    readonly kind: LockKind,
    private readonly modes: Modes = NOTHING,
  ) {}
  private get isFlock(): boolean {
    return this.kind === LockKind.FLOCK
  }
  private isMeant({ from, to }: Request, byte: number): boolean {
    return this.isFlock || (byte >= from && byte <= to)
  }
  private with(request: Request, next: (mode: LockMode) => LockMode): Held {
    if (request.closes && this.kind !== LockKind.PROCESS) return this
    const bytes = this.modes[request.file]!.map((mode, byte) =>
      this.isMeant(request, byte) ? next(mode) : mode,
    )
    return new Held(this.kind, this.modes.with(request.file, bytes))
  }
  hasOn(file: number): boolean {
    return this.modes[file]!.some((mode) => mode !== LockMode.NONE)
  }
  /** Its lock on this byte of a file, if it has one. */
  modesOf(file: number, byte: number): readonly LockMode[] {
    const mode = this.modes[file]![Math.min(byte, LAST_BYTE)]!
    return mode === LockMode.NONE ? [] : [mode]
  }
  /** What it has once it got this. */
  after(request: Request): Held {
    return this.with(request, () => request.mode)
  }
  /** What nobody can take from it while it asks. The change happens somewhere in the middle of the call. */
  during(request: Request): Held {
    return this.with(request, (mode) => {
      if (mode === LockMode.NONE || mode === request.mode) return mode
      const isGivenUp = this.isFlock || request.mode === LockMode.NONE
      return isGivenUp ? LockMode.NONE : LockMode.READ
    })
  }
  /** `flock` gives up another lock on the file before it looks whether it can have the new one. */
  afterRefusal(request: Request): Held {
    return this.isFlock ? this.during(request) : this
  }
  /** What it may have when nobody knows whether it already got this. */
  perhapsWith(request: Request): Held {
    return this.with(request, (mode) =>
      mode === LockMode.WRITE || request.mode === LockMode.NONE ? mode : request.mode,
    )
  }
  /** Whether this one can't have what it asks for at the same time. `flock` and locks on bytes know nothing of each other. */
  excludes(one: Held, request: Request): boolean {
    if (request.mode === LockMode.NONE || one.isFlock !== this.isFlock) return false
    return this.modes[request.file]!.some(
      (mode, byte) =>
        this.isMeant(request, byte) &&
        (mode === LockMode.WRITE || (mode === LockMode.READ && request.mode === LockMode.WRITE)),
    )
  }
  /**
   * Those who wait while they have something could wait for each other for ever. The kernel finds that out only for locks that
   * belong to processes, so with others a program does not do it.
   */
  mayWait({ file }: Request): boolean {
    if (this.kind === LockKind.PROCESS) return true
    const others = this.modes.filter((_, i) => !(this.isFlock && i === file))
    return others.flat().every((mode) => mode === LockMode.NONE)
  }
}
