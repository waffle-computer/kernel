/** Paths of the site that only the cases about scripts and their loads ask for. `suites/page-answers.ts` answers them. */
import { ADAPTERS } from "../../../adapters/folder.ts"

export const SCRIPTS = `/${ADAPTERS}/scripts.js`
/** The runner with the header that the guide tells a server to send. */
export const GUARDED_RUNNER = "/guarded-runner.js"
export const ASKED = { module: "/asked.js", data: "/asked.json" } as const
