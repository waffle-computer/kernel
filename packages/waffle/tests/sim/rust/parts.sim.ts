import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { partSearchesInRust, partSuitesInRust, terminalInRust } from "./suites.ts"

/** As for the core in TypeScript. */
const SEEDS = 500
/** Most of these need the same list there, and the others are only planted here. */
const ONLY_IN_ORDERS = {
  "last-thread-blocks-an-earlier-signal": "families-last-thread-in-rust",
  "signal-stays-with-a-thread-that-leaves": "families-signal-wait-in-rust",
  "continued-child-reported-as-exited": "families-at-wait-in-rust",
  "wait-ignores-the-pid": "families-after-exit-in-rust",
  "looks-at-its-wake-word-after-the-answer": "families-before-sleep-in-rust",
  "over-without-a-note": "families-every-end-of-exit-in-rust",
  "only-the-first-thread-looks-at-a-signal-for-all": "every-turn-of-a-mask-change-in-rust",
  "let-in-without-a-look-for-signals": "every-turn-of-a-mask-change-in-rust",
  "called-before-the-word-changes": "every-turn-of-a-mask-change-in-rust",
  "looked-for-a-sender-before-the-mask-changed": "sent-while-it-is-held-back-in-rust",
  "gives-back-a-lock-that-was-taken-over": "taken-over-in-a-fast-call-in-rust",
  "told-to-stop-and-takes-the-lock": "taken-over-in-a-fast-call-in-rust",
  "counts-one-more-before-it-is-noted": "every-end-of-a-fast-call-in-rust",
  "moved-to-a-block-only-up-to-the-end-of-the-ring": "a-pipe-that-grows-in-rust",
  "fifo-asleep-after-a-visit": "every-turn-of-a-fifo-open-in-rust",
  "fifo-open-counted-without-a-note": "every-end-of-a-fifo-open-in-rust",
  "fifo-recovery-never-finishes": "every-end-of-a-fifo-open-in-rust",
  "wait-remembered-after-it-is-over": "every-turn-of-two-file-locks-in-rust",
  "nobody-looks-again-after-a-death": "every-end-of-a-lock-change-in-rust",
  "added-watch-counted-without-a-note": "every-end-of-one-epoll-change-in-rust",
  "dropped-watch-without-a-note": "every-end-of-a-dropped-watch-in-rust",
  "one-shot-used-up-without-a-note": "every-end-of-a-wait-for-news-in-rust",
  "block-taken-without-a-note": "every-end-of-a-write-in-rust",
  "more-room-without-a-note": "every-end-of-a-write-in-rust",
  "begins-anew-without-a-note": "every-end-of-a-new-beginning-in-rust",
  "last-piece-of-a-long-write-goes-in-as-a-whole": "every-turn-of-a-write-that-tries-in-rust",
  "long-read-that-does-not-look-again": "every-stop-of-a-read-in-place-in-rust",
  "given-up-and-counted-in-two-changes": "every-end-of-a-lock-change-in-rust",
} as const
/** Those that take a few seconds. */
const SHORT_LISTS = [
  "families-at-wait-in-rust",
  "families-after-exit-in-rust",
  "families-before-sleep-in-rust",
  "families-last-thread-in-rust",
  "families-signal-wait-in-rust",
  "every-turn-of-a-mask-change-in-rust",
  "sent-while-it-is-held-back-in-rust",
  "taken-over-in-a-fast-call-in-rust",
  "every-end-of-a-fast-call-in-rust",
  "every-turn-of-a-pipe-in-rust",
  "a-pipe-that-grows-in-rust",
  "short-visits-to-a-fifo-in-rust",
  "every-turn-of-a-fifo-open-in-rust",
  "every-end-of-a-fifo-open-in-rust",
  "every-turn-of-two-file-locks-in-rust",
  "every-turn-of-a-kept-file-in-rust",
  "every-turn-of-the-last-reader-in-rust",
  "every-turn-of-a-write-that-tries-in-rust",
  "every-end-of-a-write-in-rust",
  "every-end-of-a-new-beginning-in-rust",
  "every-stop-of-a-read-in-place-in-rust",
  "every-end-of-one-epoll-change-in-rust",
  "every-end-of-a-dropped-watch-in-rust",
  "every-end-of-a-wait-for-news-in-rust",
] as const

/** The terminal has a file of its own. */
const suites = partSuitesInRust.filter((suite) => suite !== terminalInRust)
for (const suite of suites) {
  testSeeds(suite, SEEDS)
  testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS))
}
testFaultsInOrders(ONLY_IN_ORDERS, partSearchesInRust, suites)
for (const name of SHORT_LISTS) testOrders(name, partSearchesInRust[name])
