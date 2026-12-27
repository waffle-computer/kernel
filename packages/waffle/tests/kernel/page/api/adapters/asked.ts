/** Paths of the site that only the cases about scripts and their loads ask for. `suites/page-answers.ts` answers them. */
import { ADAPTERS } from "../../../adapters/folder.ts"

export const SCRIPTS = `/${ADAPTERS}/scripts.js`
/** The runner with the header that the guide tells a server to send. */
export const GUARDED_RUNNER = "/guarded-runner.js"
/** How paths of adapters begin that the server has only from the second request on. With `.txt` it says how many there were. */
export const LATE_ADAPTER = "/late-adapter-"
/** Of these the first request also waits for its answer, until somebody asks for the same path with `.go`. */
export const HELD_ADAPTER = `${LATE_ADAPTER}held-`
export const ASKED = { module: "/asked.js", data: "/asked.json" } as const
