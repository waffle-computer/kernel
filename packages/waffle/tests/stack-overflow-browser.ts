import {
  moreOverflowingGuests,
  overflowingGuests,
  overflowOutcome,
  runOverflowingGuest,
} from "./fixtures/stack-overflow-run.js"
import { runSweep, sweepFailure } from "./fixtures/stack-overflow-sweep-run.js"

/** One sweep's guests, as base64 text: the runner compiles them, and a page loads no compiler. */
export interface EncodedSweep {
  readonly call: string
  readonly count: number
  readonly parent: string
  readonly child: string
  readonly leaf: string
}

const decode = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))

/** @browserEntry Runs stack-overflow.test.ts's guests in real browser Workers. */
export async function runStackOverflowBrowser(sweeps: readonly EncodedSweep[]) {
  const expected = JSON.stringify(overflowOutcome)
  const guests = overflowingGuests.concat(moreOverflowingGuests)
  const failed: string[] = []
  for (const guest of guests) {
    const outcome = await runOverflowingGuest(guest, false).then(JSON.stringify, String)
    if (outcome !== expected) failed.push(`${guest.name}: ${outcome}`)
  }
  const swept = []
  for (const { call, count, parent, child, leaf } of sweeps) {
    const sources = {
      parent: decode(parent),
      child: decode(child),
      leaf: decode(leaf),
    }
    try {
      const outcome = await runSweep(sources, false)
      const failure = sweepFailure(outcome, count)
      if (failure) failed.push(`${call}: ${failure}`)
      swept.push({ call, inside: outcome.inside, count })
    } catch (error) {
      failed.push(`${call}: ${String(error)}`)
    }
  }
  return { failed, swept, guests: guests.length }
}
