import { RestoreStep } from "../../../proc/owner/message-types.js"
import type {
  RestoreControlMessage,
  RestoreLaunchMessage,
} from "../../../proc/owner/service-messages.js"
import { ProcessErrno } from "../../../proc/types.js"
import type { CapturedImage } from "../../worker/contracts.js"
import type { RestoreLauncher } from "./launch.js"

const UNAVAILABLE = "fork: the page could not load its restore code"

interface RestoreComponentHost {
  /** Load the launcher's code and build it. */
  load(): Promise<RestoreLauncher>
  send(event: RestoreControlMessage): void
  report(error: unknown): void
}

/**
 * The page's half of a continuation fork, loaded with the first one. Forks share one load. If it
 * fails, the page hears why once, every fork that waited for it fails, and the next loads again.
 */
export class RestoreComponent {
  /** Never rejects: a failed load answers nothing. */
  #loaded?: Promise<RestoreLauncher | undefined>
  /** Source images whose fork was refused here, until their owner has rolled it back. */
  readonly #refused = new Set<number>()

  constructor(private readonly host: RestoreComponentHost) {}

  get active(): boolean {
    return this.#loaded !== undefined
  }

  receive(event: RestoreLaunchMessage): void {
    // Its launcher never knew this fork, and one loaded since would not answer for it.
    if (event.kind === RestoreStep.ROLLBACK && this.#refused.has(event.attempt.sourceImage)) {
      this.#refuse(event)
      return
    }
    this.#loaded ??= this.#load()
    void this.#loaded
      .then((launcher) => (launcher ? launcher.receive(event) : this.#refuse(event)))
      .catch((error) => this.host.report(error))
  }

  captured(key: number, snapshot: CapturedImage): void {
    void this.#loaded?.then((launcher) => launcher?.captured(key, snapshot))
  }

  async dispose(): Promise<void> {
    await (await this.#loaded)?.dispose()
  }

  async #load(): Promise<RestoreLauncher | undefined> {
    try {
      return await this.host.load()
    } catch (error) {
      this.#loaded = undefined
      this.host.report(error)
      return undefined
    }
  }

  /** The owner fails the fork, then asks for its rollback. The page holds nothing to roll back. */
  #refuse({ kind, attempt }: RestoreLaunchMessage): void {
    const { sourceImage } = attempt
    if (kind === RestoreStep.ROLLBACK) {
      this.#refused.delete(sourceImage)
      this.host.send({ kind: RestoreStep.RELEASED, attempt, ok: true })
      return
    }
    this.#refused.add(sourceImage)
    this.host.send({
      kind: RestoreStep.FAILED,
      attempt,
      errno: ProcessErrno.IO,
      message: UNAVAILABLE,
    })
  }
}
