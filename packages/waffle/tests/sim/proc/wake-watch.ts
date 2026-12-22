import { RestoreKind } from "../../../browser/worker/contracts.js"
import { WorkerMessageType } from "../../../browser/worker/message-types.js"
import type { Actor, Browser, World } from "../simulator.ts"
import { OTHER } from "./program-words.ts"
import { SleepWitness } from "./sleep-checks.ts"

const PROGRAMS = "program#"

interface StartMessage {
  readonly env: Readonly<Record<string, string>>
  readonly continuation?: { readonly restore?: { readonly kind?: string } }
}

/** Reads from the messages between a page and the Workers of its program where that program is. */
export class WakeWatch {
  /** The Workers that were told to run the program, and those of them that are to wake it. */
  private readonly told = new Set<string>()
  private readonly waking = new Set<string>()
  private wakes = 0
  private hasFailed = false

  constructor(
    private readonly world: World,
    private readonly browser: () => Browser,
    private readonly page: () => Actor,
  ) {}

  /** No Worker runs the program now. */
  get asleep(): boolean {
    return Array.from(this.told).every((client) => !this.isAlive(client))
  }

  /** A Worker is to wake the program and has not said yet that it can. */
  get isWaking(): boolean {
    return this.wakingWorker() !== undefined
  }

  /** And it waits for a script that does not come. */
  get isStuck(): boolean {
    const client = this.wakingWorker()
    return this.browser()
      .heldScripts()
      .some((script) => script.client === client)
  }

  witness(waking: string, stuck: string): void {
    if (!this.isWaking) return
    this.world.sometimes(waking)
    if (this.isStuck) this.world.sometimes(stuck)
  }

  noteStart(client: string, message: unknown): void {
    if (!client.startsWith(PROGRAMS)) return
    const data = (Array.isArray(message) ? message[0] : message) as StartMessage & object
    if ("type" in data || OTHER in data.env) return
    this.told.add(client)
    if (data.continuation?.restore?.kind === RestoreKind.SLEEP) this.waking.add(client)
  }

  /** The Worker `client` ended with an error of its own. */
  noteError(client: string): void {
    if (this.waking.has(client)) this.hasFailed = true
  }

  noteReply(client: string, message: unknown): void {
    if (!this.told.has(client)) return
    const { type } = message as { readonly type?: string }
    if (type === WorkerMessageType.SLEEP_EXITED)
      this.world.sometimes(this.wakes > 0 ? SleepWitness.SLEPT_AGAIN : SleepWitness.SLEPT)
    if (type === WorkerMessageType.WAKE_FAILED) this.hasFailed = true
    if (type !== WorkerMessageType.WAKE_READY) return
    this.waking.delete(client)
    this.wakes += 1
    this.world.sometimes(SleepWitness.WOKE)
    if (this.hasFailed) this.world.sometimes(SleepWitness.WOKE_AFTER_FAILURE)
  }

  private isAlive(client: string): boolean {
    return this.browser()
      .workersOf(this.page())
      .some(({ name, alive }) => alive && name === client)
  }

  private wakingWorker(): string | undefined {
    return Array.from(this.waking).find((client) => this.isAlive(client))
  }
}
