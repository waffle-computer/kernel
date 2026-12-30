import { testOldTree } from "./old-tree-tests.ts"
import { diskSuiteWith } from "./suite.ts"

testOldTree((change) => diskSuiteWith("disk-old-tree", change))
