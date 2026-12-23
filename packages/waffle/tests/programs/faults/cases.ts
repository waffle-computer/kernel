/** Programs that read outside their memory. Each ends alone, and the next one in the same page runs. */
import { type Case, lines } from "../case.ts"

/** Not the 139 of Linux, because no signal has ended it. */
const FAULT = 1
const reads = (how: string, name: string, linux: string): Case => ({
  name,
  script: `outside ${how} 2>/dev/null; echo status $?; outside`,
  out: lines("begins", `status ${FAULT}`, "begins", "ends"),
  fails: { linux },
})

const cases: readonly Case[] = [
  reads("load", "a load outside the memory ends only its program", "SIGSEGV ends it, status 139"),
  reads(
    "writev",
    "a list for writev outside the memory ends only its program",
    "the kernel reads the list, and says EFAULT",
  ),
]
export default cases
