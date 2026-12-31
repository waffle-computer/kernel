/** Who hears of a change while another tab has the volume. */
import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import {
  diskRestInRust,
  diskRestSearchesInRust,
  restWokenEarly,
  wokenEarlySearchesInRust,
} from "./suites.ts"

const SEEDS = 500
const EVERY_STEP = "every-step-of-a-change-as-the-disk-looks-in-rust"
/** No program ends in the lists of the others, so that nothing but the fault itself can go wrong there. */
const IN_ORDERS = {
  "change-does-not-wake-the-disk": EVERY_STEP,
  "file-without-a-name-counts": "files-without-a-name-as-the-disk-looks-in-rust",
  "looks-again-left-out": "files-without-a-name-as-the-disk-looks-in-rust",
  "disk-not-woken-after-a-lost-program": "every-end-of-a-change-as-the-disk-looks-in-rust",
} as const

testSeeds(diskRestInRust, SEEDS)
testFaults(diskRestInRust, faultsForSeeds(diskRestInRust, {}))
testFaultsInOrders(IN_ORDERS, diskRestSearchesInRust, [diskRestInRust])
testFaultsInOrders({ "woken-only-before-the-change": EVERY_STEP }, wokenEarlySearchesInRust, [
  restWokenEarly,
])
for (const [name, search] of Object.entries(diskRestSearchesInRust)) testOrders(name, search)
