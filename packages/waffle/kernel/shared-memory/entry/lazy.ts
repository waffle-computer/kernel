import type { MappingRange, Workspace } from "../exchange/thread.ts"
import type { Guest } from "../../abi/guest.ts"
import type { NotedProgram } from "../exchange/contract.ts"
import type { Binder, EntryHost, ExchangeBinding } from "./contract.ts"

/** Whose exchange it is. */
interface Owner {
  /** Its memory, by the number in the kernel's table. */
  readonly memory: number
  readonly program: NotedProgram | undefined
  /** Finds the room only when it is asked, and throws when there is none. */
  roomOf(): Workspace
}

/** The exchange of one thread. Its module comes when this one first needs it, also when another thread has made the mapping. */
export class LazyExchange {
  private bound: ExchangeBinding | undefined
  /** The last one, for an exchange that comes later. */
  private turn: number | undefined
  private coming: Promise<void> | undefined
  private hasLeft = false
  readonly run: ExchangeBinding
  readonly homes: { get(part: number): SharedArrayBuffer | undefined }

  constructor(
    private readonly host: Pick<EntryHost, "load" | "buffers" | "hasMaps">,
    private readonly guest: Guest,
    private readonly owner: Owner,
  ) {
    this.run = {
      setTurn: (turn) => this.setTurn(turn),
      note: (address, bytes) => this.note(address, bytes),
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

  /** Rejects when the module can't be had, or comes too late. The next one tries again. */
  ready(): Promise<void> {
    if (this.bound) return Promise.resolve()
    this.coming ??= this.host
      .load()
      .then((bind: Binder) => this.bind(bind))
      .finally(() => (this.coming = undefined))
    return this.coming
  }

  /** The thread is gone for good. From now on its memory can belong to another program. */
  leave(): void {
    this.hasLeft = true
  }

  private bind(bind: Binder): void {
    // Finding the room already writes into the memory.
    if (this.hasLeft) throw new Error("The exchange came after its thread had left")
    const bound = bind(this.guest, this.owner.roomOf())
    if (this.turn !== undefined) bound.setTurn(this.turn)
    this.bound = bound
  }

  private setTurn(turn: number): void {
    this.turn = turn
    if (this.bound) return this.bound.setTurn(turn)
    // The program notes its stores with it from its first one on.
    const { program } = this.owner
    if (program) program.note_turn.value = turn
  }
  /** A note that nobody takes is a store that nobody else ever sees. Where nothing is mapped it isn't about anything. */
  private note(address: number, bytes: number): void {
    if (this.bound) return this.bound.note(address, bytes)
    if (this.host.hasMaps(this.owner.memory)) throw new Error("A note before the exchange is here")
  }

  private loaded(): ExchangeBinding {
    if (!this.bound) throw new Error("The exchange is not here yet")
    return this.bound
  }
}
