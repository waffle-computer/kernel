// Import this second in a skewed Worker entry that compares its clock with the kernel's: the first
// clock read after the comparison reports how far off the clock can still be.
import { bootClockError } from "../../core/control/boot-clock.js"
import { reportClockError } from "./clock-errors.js"
import { observeClockReads } from "./skewed-origin.js"

observeClockReads(() => {
  const errorNs = bootClockError()
  if (errorNs === undefined) return
  observeClockReads(() => {})
  reportClockError(errorNs)
})
