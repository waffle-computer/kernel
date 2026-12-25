import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import {
  epollInRust,
  fileLocksInRust,
  keptFilesInRust,
  partSearchesInRust,
  pipeInRust,
} from "./suites.ts"

/** As for the core in TypeScript. */
const SEEDS = 500
const suites = [pipeInRust, epollInRust, fileLocksInRust, keptFilesInRust]
/**
 * The first four need the same lists there. In TypeScript a seed finds a block without a note, and that takes several times as
 * long. The last three faults are only planted here.
 */
const ONLY_IN_ORDERS = {
  "moved-to-a-block-only-up-to-the-end-of-the-ring": "a-pipe-that-grows-in-rust",
  "wait-remembered-after-it-is-over": "every-turn-of-two-file-locks-in-rust",
  "nobody-looks-again-after-a-death": "every-end-of-a-lock-change-in-rust",
  "added-watch-counted-without-a-note": "every-end-of-one-epoll-change-in-rust",
  "block-taken-without-a-note": "every-end-of-a-write-in-rust",
  "begins-anew-without-a-note": "every-end-of-a-new-beginning-in-rust",
  "long-read-that-does-not-look-again": "every-stop-of-a-read-in-place-in-rust",
  "given-up-and-counted-in-two-changes": "every-end-of-a-lock-change-in-rust",
} as const
/** Those that take a few seconds. */
const SHORT_LISTS = [
  "every-turn-of-a-pipe-in-rust",
  "a-pipe-that-grows-in-rust",
  "every-turn-of-two-file-locks-in-rust",
  "every-turn-of-the-last-reader-in-rust",
  "every-end-of-a-write-in-rust",
  "every-end-of-a-new-beginning-in-rust",
  "every-stop-of-a-read-in-place-in-rust",
  "every-end-of-one-epoll-change-in-rust",
] as const

for (const suite of suites) {
  testSeeds(suite, SEEDS)
  testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS))
}
testFaultsInOrders(ONLY_IN_ORDERS, partSearchesInRust, suites)
for (const name of SHORT_LISTS) testOrders(name, partSearchesInRust[name])
