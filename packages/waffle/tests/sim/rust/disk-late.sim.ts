import { testFull, testLate } from "../disk/search/late-tests.ts"
import { lateInRust } from "./search-suites.ts"

const [late, again, ends, full, fullEnds] = lateInRust
testLate(late, again, ends)
testFull(full, fullEnds)
