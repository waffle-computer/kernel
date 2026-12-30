import { testNewVolume } from "../disk/new-volume-tests.ts"
import { testOldTree } from "../disk/old-tree-tests.ts"
import { testOrderRules } from "../disk/order-rules-tests.ts"
import { testOldFolder } from "../disk/old-folder-tests.ts"
import { testLeftOut } from "../disk/left-out-tests.ts"
import { testOrder } from "../disk/order-tests.ts"
import { testPagesToCome } from "../disk/pages-to-come-tests.ts"
import { diskSuiteWith, shortSuite } from "../disk/suite.ts"
import { diskInRust, inRust, orderInRust, tornInRust } from "./disk-suites.ts"

testNewVolume(diskInRust, orderInRust, tornInRust)
testOldTree((change) => inRust(diskSuiteWith("disk-old-tree", change)))
testOrderRules(orderInRust, tornInRust)
testOldFolder(orderInRust, tornInRust)
testLeftOut(orderInRust, inRust(shortSuite))
testOrder(orderInRust)
testPagesToCome(orderInRust)
