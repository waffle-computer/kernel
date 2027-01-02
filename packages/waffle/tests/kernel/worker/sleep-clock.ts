/** Load before the kernel. Its shared clock must follow the same changes to performance.now as the sleep it times. */
import { realNow, still } from "../core/still-clock.ts"
import "../../../store/clock.ts"

// The store has kept the test clock. Let the test set the local clock without rounding it through the time origin.
performance.now = realNow
still.now = () => performance.timeOrigin + performance.now()
