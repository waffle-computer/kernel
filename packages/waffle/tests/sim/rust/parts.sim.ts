import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { partSearchesInRust, partSuitesInRust } from "./suites.ts"

/** As for the core in TypeScript. */
const SEEDS = 500
/**
 * Most of these need the same list there. In TypeScript a seed finds a block without a note, and that takes several times as long.
 * The others are only planted here.
 */
const ONLY_IN_ORDERS = {
  "only-the-first-thread-looks-at-a-signal-for-all": "every-turn-of-a-mask-change-in-rust",
  "let-in-without-a-look-for-signals": "every-turn-of-a-mask-change-in-rust",
  "called-before-the-word-changes": "every-turn-of-a-mask-change-in-rust",
  "looked-for-a-sender-before-the-mask-changed": "sent-while-it-is-held-back-in-rust",
  "gives-back-a-lock-that-was-taken-over": "taken-over-in-a-fast-call-in-rust",
  "told-to-stop-and-takes-the-lock": "taken-over-in-a-fast-call-in-rust",
  "counts-one-more-before-it-is-noted": "every-end-of-a-fast-call-in-rust",
  "moved-to-a-block-only-up-to-the-end-of-the-ring": "a-pipe-that-grows-in-rust",
  "wait-remembered-after-it-is-over": "every-turn-of-two-file-locks-in-rust",
  "nobody-looks-again-after-a-death": "every-end-of-a-lock-change-in-rust",
  "added-watch-counted-without-a-note": "every-end-of-one-epoll-change-in-rust",
  "dropped-watch-without-a-note": "every-end-of-a-dropped-watch-in-rust",
  "one-shot-used-up-without-a-note": "every-end-of-a-wait-for-news-in-rust",
  "block-taken-without-a-note": "every-end-of-a-write-in-rust",
  "more-room-without-a-note": "every-end-of-a-write-in-rust",
  "begins-anew-without-a-note": "every-end-of-a-new-beginning-in-rust",
  "long-read-that-does-not-look-again": "every-stop-of-a-read-in-place-in-rust",
  "given-up-and-counted-in-two-changes": "every-end-of-a-lock-change-in-rust",
  "every-group-without-a-shell-is-hung-up": "every-end-of-a-shell-in-rust",
  "notes-of-the-page-forgotten-when-a-worker-ends": "a-writer-that-sees-to-the-page-in-rust",
  "newer-size-forgotten": "a-writer-that-sees-to-the-page-in-rust",
  "no-second-look-at-the-room": "every-stop-of-a-writer-without-room-in-rust",
  "write-says-that-all-went-in": "every-stop-of-a-writer-without-room-in-rust",
  "output-of-an-ended-writer-never-told": "every-end-of-a-writer-in-rust",
  "keys-dropped-that-nobody-has-looked-at": "keys-while-the-input-is-thrown-away-in-rust",
  "typed-over-keys-that-may-come-back": "a-paste-longer-than-its-ring-in-rust",
  "keys-said-to-be-taken-before-it-counts": "a-paste-longer-than-its-ring-in-rust",
  "page-not-told-of-room-for-the-rest-of-a-paste": "a-paste-longer-than-its-ring-in-rust",
  "next-one-does-not-tell-of-room-for-keys": "a-paste-longer-than-its-ring-in-rust",
  "page-not-told-again-when-a-worker-ends": "a-paste-longer-than-its-ring-in-rust",
} as const
/** Those that take a few seconds. */
const SHORT_LISTS = [
  "every-turn-of-a-mask-change-in-rust",
  "sent-while-it-is-held-back-in-rust",
  "taken-over-in-a-fast-call-in-rust",
  "every-end-of-a-fast-call-in-rust",
  "every-turn-of-a-pipe-in-rust",
  "a-pipe-that-grows-in-rust",
  "every-turn-of-two-file-locks-in-rust",
  "every-turn-of-the-last-reader-in-rust",
  "every-end-of-a-write-in-rust",
  "every-end-of-a-new-beginning-in-rust",
  "every-stop-of-a-read-in-place-in-rust",
  "every-end-of-one-epoll-change-in-rust",
  "every-end-of-a-dropped-watch-in-rust",
  "every-end-of-a-wait-for-news-in-rust",
  "a-writer-that-sees-to-the-page-in-rust",
  "every-stop-of-a-writer-without-room-in-rust",
  "every-stop-of-the-page-in-its-first-look-in-rust",
  "a-paste-longer-than-its-ring-in-rust",
  "keys-after-the-output-is-stopped-in-rust",
  "keys-while-the-settings-change-in-rust",
  "keys-while-the-input-is-thrown-away-in-rust",
  "every-end-of-a-shell-in-rust",
] as const

for (const suite of partSuitesInRust) {
  testSeeds(suite, SEEDS)
  testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS))
}
testFaultsInOrders(ONLY_IN_ORDERS, partSearchesInRust, partSuitesInRust)
for (const name of SHORT_LISTS) testOrders(name, partSearchesInRust[name])
