import type { MappingRange, Workspace } from "../exchange/thread.ts"
import type { Guest } from "../../abi/guest.ts"
import type { NotedProgram } from "../exchange/contract.ts"
import type { Binder, EntryHost, ExchangeBinding } from "./contract.ts"

/** The exchange of one thread. Its module comes when the first mapping is there, also when another thread has made that. */
export class LazyExchange {
  private bound: ExchangeBinding | undefined
  private coming: Promise<void> | undefined
  readonly run: ExchangeBinding
  readonly homes: { get(part: number): SharedArrayBuffer | undefined }

  /** `roomOf` finds the room only then, and throws when there is none. */
  constructor(
    private readonly host: Pick<EntryHost, "load" | "buffers">,
    private readonly guest: Guest,
    program: NotedProgram | undefined,
    private readonly roomOf: () => Workspace,
  ) {
    this.run = {
      setTurn: (turn) => {
        if (program) program.note_turn.value = turn
      },
      // Before that nothing is mapped that a note could be about.
      note: (address, bytes) => this.bound?.note(address, bytes),
      // It has to be looked at, and then there is no buffer, so the thread waits for this.
      hasStores: (map) => this.bound?.hasStores(map) ?? true,
      fill: (map: MappingRange, file) => this.loaded().fill(map, file),
      exchange: ((...given: Parameters<ExchangeBinding["exchange"]>) =>
        this.loaded().exchange(...given)) as ExchangeBinding["exchange"],
    }
    this.homes = { get: (part) => this.bound && host.buffers.get(part) }
  }

  get isReady(): boolean {
    return this.bound !== undefined
  }

  /** Rejects when the module can't be had. The next one tries again. */
  ready(): Promise<void> {
    if (this.bound) return Promise.resolve()
    this.coming ??= this.host
      .load()
      .then((bind: Binder) => void (this.bound = bind(this.guest, this.roomOf())))
      .finally(() => (this.coming = undefined))
    return this.coming
  }

  private loaded(): ExchangeBinding {
    if (!this.bound) throw new Error("The exchange is not here yet")
    return this.bound
  }
}
