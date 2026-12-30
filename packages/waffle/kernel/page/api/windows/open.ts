/** Opens the display of a page. It starts no Worker before there is something to show. */
import { graphicsSessionOwner } from "../../../../browser/display/eligibility.ts"
import {
  createDisplayOwner,
  type GraphicsSession,
  type RuntimeDisplay,
} from "../../../../browser/display/owner.ts"
import { bytes } from "../../../../memory/platform.ts"
import type { Image } from "../../../graphics/messages.ts"
import type { Program } from "../../own/process.ts"
import type { Page, Started } from "../page.ts"
import { GraphicsDesk } from "./desk.ts"

export interface OpenDisplay {
  readonly display: RuntimeDisplay
  /** Throws for a session of another display, and for one that has ended. */
  check(session: GraphicsSession): void
  /** `program` and all that it starts may use the graphics card as long as the session lasts. */
  allow(session: GraphicsSession, program: Program): void
  /** Whether the program that has connected to a service of the page still runs, and may use the graphics card. */
  isEligible(peer: Image): boolean
}

export function openDisplay({ started, ending, life }: Page): OpenDisplay {
  const { ledger } = life.memory
  const owner = createDisplayOwner(() => ending.mustGoOn(), {
    worker: life.plan.sources.display,
    patienceMs: life.plan.shutdownTimeoutMs,
    allocate: (length) => ledger.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
  })
  const { display } = owner
  let desk: GraphicsDesk | undefined
  ending.onClose(() => {
    desk?.end()
    return owner.dispose()
  })
  // Before any program starts, because those wait for the same.
  const serve = (machine: Started): void => {
    desk = new GraphicsDesk(owner, ledger, machine)
    machine.serveGraphics(desk)
  }
  // Each call tells of a failed start.
  started.then(serve, () => {})
  return {
    display,
    check: (session) => void graphicsSessionOwner(session, display),
    allow: (session, program) => desk?.allow(session, program),
    isEligible: (peer) => desk?.isEligible(peer) ?? false,
  }
}
