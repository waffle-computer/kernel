/** How the programs of one command reach other computers. */
import type { NetworkEgress } from "../../../../browser/net/outbound.ts"
import { unless } from "../../own/unless.ts"

export interface Gateway {
  /** What the kernel knows it by. */
  readonly number: number
  close(): Promise<void>
}
export type OpenGateway = (egress: NetworkEgress) => Promise<Gateway>

export class WayOut {
  private opening: Promise<Gateway> | undefined

  constructor(
    private readonly openGateway: OpenGateway,
    private readonly egress: NetworkEgress | undefined,
  ) {}

  /** Answers the number for the command's first program. There is none without an egress, and when `signal` is aborted first. */
  async open(signal: AbortSignal): Promise<number | undefined> {
    if (!this.egress || signal.aborted) return undefined
    this.opening = this.openGateway(this.egress)
    return (await unless(signal, this.opening))?.number
  }
  /** When the last program of the command is over. The code for it may still be on its way, so nobody waits for this. */
  close(): void {
    // Whoever opened it has heard of a failure. The end of the runtime closes it too.
    this.opening?.then((gateway) => gateway.close()).catch(() => {})
  }
}
