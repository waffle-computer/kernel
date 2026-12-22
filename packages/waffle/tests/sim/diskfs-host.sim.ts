import { checkSuite } from "./check-suite.ts"
import { hostSuite } from "./diskfs/host-suite.ts"

checkSuite(hostSuite)
