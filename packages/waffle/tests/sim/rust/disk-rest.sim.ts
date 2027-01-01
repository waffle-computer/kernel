/** Who hears of a change while another tab has the volume. */
import { expect, test } from "bun:test"
import { ThreadRunner } from "../engine.ts"
import { lostRemovals, wholeChanges } from "../parts/disk-rest/orders.ts"
import { RestMoment } from "../parts/disk-rest/properties.ts"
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
/** The first one shows in one of about 10,000 seeds, and the second one in none of 12,000. */
const HARDLY_BY_SEEDS = {
  "looks-at-the-files-without-the-lock": "every-end-of-a-change-as-the-disk-looks-in-rust",
  "said-to-be-awake-before-a-sync-wakes-it": "every-end-of-a-sync-in-rust",
} as const
/** A program ends only in the lists for the faults that need it. */
const IN_ORDERS = {
  "change-does-not-wake-the-disk": EVERY_STEP,
  "file-without-a-name-counts": "files-without-a-name-as-the-disk-looks-in-rust",
  "looks-again-left-out": "files-without-a-name-as-the-disk-looks-in-rust",
  "disk-not-woken-after-a-lost-program": "every-end-of-a-change-as-the-disk-rests-in-rust",
  "sleeping-disk-not-woken-after-a-lost-program": "every-end-of-a-change-as-the-disk-rests-in-rust",
  "directory-overlooked-by-a-page-that-is-left": "every-step-of-a-page-that-is-left-in-rust",
  "page-that-is-left-wants-two-equal-looks": "every-step-of-a-page-that-is-left-in-rust",
  "page-that-is-left-waits-for-no-change": "every-end-of-a-program-as-a-page-is-left-in-rust",
  ...HARDLY_BY_SEEDS,
} as const

testSeeds(diskRestInRust, SEEDS)
test("a program that ends when its change is whole takes nothing back", async () => {
  const runner = await ThreadRunner.open(diskRestInRust)
  try {
    const reports = Array.from(wholeChanges(runner, diskRestInRust), (one, i) =>
      runner.runCase(BigInt(i), one),
    )
    expect(reports).toHaveLength(2)
    for (const { violation, coverage } of reports) {
      expect(violation).toBeUndefined()
      expect(coverage.sometimes).toHaveProperty([RestMoment.MIDDLE])
      expect(coverage.sometimes).not.toHaveProperty([RestMoment.TAKEN_BACK])
    }
  } finally {
    runner.close()
  }
})
test("a program that ends before its file has lost the name removes nothing", async () => {
  const runner = await ThreadRunner.open(diskRestInRust)
  try {
    const hasRemoved = Array.from(lostRemovals(runner, diskRestInRust), (one, i) => {
      const { violation, coverage } = runner.runCase(BigInt(i), one)
      expect(violation).toBeUndefined()
      return RestMoment.REMOVED in coverage.sometimes
    })
    const first = hasRemoved.indexOf(true)
    expect(first).toBeGreaterThan(0)
    expect(hasRemoved.slice(first)).not.toContain(false)
  } finally {
    runner.close()
  }
})
testFaults(diskRestInRust, faultsForSeeds(diskRestInRust, HARDLY_BY_SEEDS))
testFaultsInOrders(IN_ORDERS, diskRestSearchesInRust, [diskRestInRust])
testFaultsInOrders({ "woken-only-before-the-change": EVERY_STEP }, wokenEarlySearchesInRust, [
  restWokenEarly,
])
for (const [name, search] of Object.entries(diskRestSearchesInRust)) testOrders(name, search)
