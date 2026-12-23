/** The new kernel for `both.ts`. */
import { place } from "../terminals/page.ts"
import "../programs/lab-page.ts"
import { exposeTerminals } from "./both-page.ts"

exposeTerminals((argv) => place.open(argv))
