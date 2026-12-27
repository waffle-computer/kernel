import { join } from "node:path"
import fc from "fast-check"
import { ChannelHub, type OriginChannel } from "../../origin/channels.ts"
import { buildProgram } from "../../program.ts"
import type { Suite } from "../../suite.ts"
import type * as refusalsProgram from "../programs/refusals.ts"

const PROGRAM = join(import.meta.dir, "..", "programs", "refusals.ts")
const ARRIVED = "refusals.arrived"

/** A channel that somebody else listens to. Without a listener nothing is cloned. */
export function heardChannel(): OriginChannel<unknown> {
  const hub = new ChannelHub()
  const open = (name: string) =>
    hub.open<unknown>({ name, suspended: false, closed: false }, "news", () => {})
  open("listener")
  return open("page")
}

/** Writes down what a program can read in the errors of the simulated browser, and sends it to somebody. */
export const refusals: Suite<null> = {
  name: "refusals",
  input: fc.constant(null),
  always: [ARRIVED],
  sometimes: [],
  delays: [0],
  mutants: [],
  async prepare(mutant) {
    const program = await buildProgram<typeof refusalsProgram>(PROGRAM, mutant)
    return {
      fingerprint: program.fingerprint,
      async run(world) {
        const page = world.spawn("page", program)
        const channel = heardChannel()
        const sent = await world.call(page, "send", (exports) => exports.sendRefusals(channel))
        world.note(sent)
        world.always(ARRIVED, sent.includes("DataCloneError"), "the errors did not arrive")
      },
    }
  },
}
