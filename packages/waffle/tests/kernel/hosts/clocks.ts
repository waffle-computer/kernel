/** The clocks stand still while a case runs, also the one that all agents of a page share. Load this before the kernel. */
import { realNow, still } from "../core/still-clock.ts"
import { sharedNow } from "../../../store/clock.ts"
import { clock, stopClock } from "../world.ts"

// The store has captured its clock. The runner measures elapsed time on the real one.
performance.now = realNow

/** Far more than two agents' beginnings differ, and far less than there is between the clock of the cases and a real one. */
const A_MINUTE_MS = 60_000
export function stopClocks(): void {
  stopClock()
  still.now = () => clock.now
  // WebKit works out anew when this agent began for whoever asks, so the store may have got another answer than `still`.
  const later = sharedNow() - clock.now
  still.now = () => clock.now - later
  if (Math.abs(later) > A_MINUTE_MS || sharedNow() !== clock.now)
    throw new Error("Load hosts/clocks.ts before the kernel")
}
