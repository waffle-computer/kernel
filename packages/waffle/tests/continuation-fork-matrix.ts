import { execWaitCases } from "./continuation-exec-waits.js"
import { threadedRaces } from "./continuation-threaded-races.js"
import { threadedCases } from "./continuation-threaded.js"
import { accountingCases } from "./continuation-fork-accounting.js"
import { admissionCases } from "./continuation-fork-admission.js"
import { faultCases } from "./continuation-fork-faults.js"
import { ownerIsolationCases } from "./continuation-fork-owner-isolation.js"
import { portableCases } from "./continuation-fork-portable.js"
import { protocolCases } from "./continuation-fork-protocol.js"
import { stopCases } from "./continuation-fork-stop.js"
import { transcriptCases } from "./continuation-transcripts.js"

export const continuationCases = portableCases.concat(
  threadedCases,
  threadedRaces,
  execWaitCases,
  admissionCases,
  stopCases,
  protocolCases,
  faultCases,
  accountingCases,
  ownerIsolationCases,
  transcriptCases,
)
if (new Set(continuationCases.map((entry) => entry.name)).size !== continuationCases.length)
  throw new Error("Duplicate continuation fork case name")
