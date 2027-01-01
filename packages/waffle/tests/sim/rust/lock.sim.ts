import { expect, test } from "bun:test"
import { LockProperty } from "../lock/properties.ts"
import { Crate } from "./crates.ts"
import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { lockLivesInRust, lockSearchesInRust, lockTurnsInRust } from "./suites.ts"

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const [TURNS, LIVES] = [1_000, 500] as const
/** About nine times as many as the rarest of these faults takes on average. */
const FAULT_SEEDS = 5_000
const suites = [lockTurnsInRust, lockLivesInRust]
/**
 * Seeds seldom find any but the two before the last two. Those are here because their list lets a Worker leave its lock to the page.
 * For the last two the page has to wait for the lock in vain at first.
 */
const ONLY_IN_ORDERS = {
  "given-back-once": "owner-of-the-lock-dies-in-rust",
  "freed-for-a-stopped-one-and-nobody-told": "last-win-in-rust",
  "freed-for-a-stopped-one-and-nobody-woken": "last-win-in-rust",
  "looked-at-then-taken-over": "last-win-in-rust",
  "told-to-stop-and-tidies-up-under-the-lock": "tidies-after-last-win-in-rust",
  "told-to-stop-and-takes-the-lock-at-its-end": "last-win-in-rust",
  "told-to-stop-and-keeps-the-lock-it-waited-for": "ends-after-stop-in-rust",
  "told-to-stop-and-wins-the-lock-again": "ends-after-stop-in-rust",
  "given-up-without-a-second-wait": "page-gets-the-lock-late-in-rust",
  "given-up-and-nothing-inherited": "page-gets-the-lock-late-in-rust",
} as const

test("a missing wake call and a wake that reaches nobody are distinct faults", () => {
  const release = { file: Crate.LOCK, find: "        head().lock().notify(1);\n", caughtBy: LockProperty.WOKEN }
  const fault = (name: string) => lockLivesInRust.mutants.find((one) => one.name === name)
  expect(fault("freed-for-a-stopped-one-and-nobody-told")).toMatchObject({ ...release, replace: "" })
  expect(fault("freed-for-a-stopped-one-and-nobody-woken")).toMatchObject({
    ...release,
    replace: "        head().lock().notify(0);\n",
  })
})

testSeeds(lockTurnsInRust, TURNS)
testSeeds(lockLivesInRust, LIVES)
for (const suite of suites) testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS), FAULT_SEEDS)
testFaultsInOrders(ONLY_IN_ORDERS, lockSearchesInRust, suites)

/** One has a few thousand, the others a few hundred at most. The long run has the rest. */
const SHORT_LISTS = [
  "last-win-in-rust",
  "page-gets-the-lock-late-in-rust",
  "retired-writer-in-rust",
  "ends-after-stop-in-rust",
  "owner-of-the-lock-dies-in-rust",
  "owner-of-the-lock-tidies-up-in-rust",
] as const
for (const name of SHORT_LISTS) testOrders(name, lockSearchesInRust[name])
