import { faultsForSeeds, testFaultsInOrders, testOrders } from "../lock/order-tests.ts"
import { familyLists } from "../parts/families/mistakes.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { SUFFIX } from "./suffix.ts"
import { partSearchesInRust, partSuitesInRust, terminalInRust } from "./suites.ts"

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const SEEDS = 500
const family = familyLists(SUFFIX)
/** Which list finds what hardly any seed comes to. */
const ONLY_IN_ORDERS = {
  ...family.faults,
  "slept-without-a-second-look": "every-turn-of-a-mask-change-in-rust",
  "only-the-first-thread-looks-at-a-signal-for-all": "every-turn-of-a-mask-change-in-rust",
  "let-in-without-a-look-for-signals": "every-turn-of-a-mask-change-in-rust",
  "called-before-the-word-changes": "every-turn-of-a-mask-change-in-rust",
  "looked-for-a-sender-before-the-mask-changed": "sent-while-it-is-held-back-in-rust",
  "looked-for-signals-before-the-lock": "every-turn-of-a-signal-in-fork-in-rust",
  "what-comes-before-that-part-forgotten": "every-turn-of-a-signal-in-fork-in-rust",
  "gives-back-a-lock-that-was-taken-over": "taken-over-in-a-fast-call-in-rust",
  "told-to-stop-and-takes-the-lock": "taken-over-in-a-fast-call-in-rust",
  "counts-one-more-before-it-is-noted": "every-end-of-a-fast-call-in-rust",
  "moved-to-a-block-only-up-to-the-end-of-the-ring": "a-pipe-that-grows-in-rust",
  "writer-not-called-when-blocks-come-back": "a-pipe-that-grows-before-the-call-in-rust",
  "writer-not-called-after-a-long-write-in-vain": "a-block-that-comes-back-before-the-call-in-rust",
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
  "block-kept-after-a-write-in-vain": "every-stop-of-a-write-through-a-block-in-rust",
  "block-given-without-a-note": "every-end-of-a-write-through-a-block-in-rust",
  "given-up-and-counted-in-two-changes": "every-end-of-a-lock-change-in-rust",
  // Seeds find some of these too, but each of the lists has one of its own.
  "connected-and-nobody-told": "every-turn-of-a-connection-in-rust",
  "longer-queue-admits-nobody": "every-turn-at-a-full-queue-in-rust",
  "queue-is-longer-and-nobody-told": "every-turn-at-a-full-queue-in-rust",
  "listener-closed-and-nobody-told": "every-turn-of-a-listener-that-ends-in-rust",
  "listener-at-a-name-shut-down-and-nobody-told": "every-turn-of-two-at-a-listener-in-rust",
  "listener-at-a-port-shut-down-and-nobody-told": "every-turn-of-two-at-a-listener-in-rust",
  "nobody-reads-any-more-and-the-writer-not-told": "every-turn-of-a-hang-up-in-rust",
  "waits-for-an-empty-connection-and-asks-for-no-room": "every-turn-of-a-long-write-in-rust",
  "block-refused-that-is-not-full": "every-turn-of-a-long-write-in-rust",
  "sends-no-more-and-the-reader-not-told": "every-turn-of-the-last-bytes-in-rust",
  "reserved-without-a-note": "every-end-of-a-connect-in-rust",
  "admitted-without-a-note": "every-end-of-an-accept-in-rust",
  "queued-without-a-note": "every-end-of-a-connect-in-rust",
  "pipe-taken-before-that-is-noted": "every-end-of-a-connect-with-used-pipes-in-rust",
  "out-of-the-queue-without-a-note": "every-end-of-an-accept-in-rust",
  "queue-forgotten-without-a-note": "every-end-of-a-listener-in-rust",
  "bytes-gone-without-a-note": "every-end-of-one-side-in-rust",
  "block-of-a-lost-writer-stays": "every-end-of-a-long-write-in-rust",
  "kept-though-it-is-about-to-be-freed": "every-turn-at-a-file-that-is-kept-again-in-rust",
  "put-back-twice-and-closed-again": "every-end-of-an-undo-at-an-open-file-in-rust",
  "finished-twice-and-closed-again": "every-end-of-an-undo-at-an-open-file-in-rust",
  "names-that-moved-closed-after-the-burial": "every-end-of-a-change-of-an-open-file-in-rust",
  "buried-before-it-is-gone": "every-kill-at-an-open-file-in-rust",
} as const
/** Those that take a few seconds. */
const SHORT_LISTS = [
  ...family.short,
  "every-turn-of-a-mask-change-in-rust",
  "sent-while-it-is-held-back-in-rust",
  "every-turn-of-a-signal-in-fork-in-rust",
  "taken-over-in-a-fast-call-in-rust",
  "every-end-of-a-fast-call-in-rust",
  "every-turn-of-a-pipe-in-rust",
  "a-pipe-that-grows-in-rust",
  "a-pipe-that-grows-before-the-call-in-rust",
  "a-block-that-comes-back-before-the-call-in-rust",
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
  "every-stop-of-a-long-read-of-a-program-in-rust",
  "every-stop-of-a-write-through-a-block-in-rust",
  "every-end-of-a-write-through-a-block-in-rust",
  "every-end-of-one-epoll-change-in-rust",
  "every-end-of-a-dropped-watch-in-rust",
  "every-end-of-a-wait-for-news-in-rust",
  "every-turn-of-a-connection-in-rust",
  "every-turn-at-a-full-queue-in-rust",
  "every-turn-of-a-listener-that-ends-in-rust",
  "every-turn-of-two-at-a-listener-in-rust",
  "every-turn-of-a-hang-up-in-rust",
  "every-turn-of-a-long-write-in-rust",
  "every-turn-of-the-last-bytes-in-rust",
  "every-end-of-a-connect-in-rust",
  "every-end-of-a-connect-with-used-pipes-in-rust",
  "every-end-of-an-accept-in-rust",
  "every-end-of-a-listener-in-rust",
  "every-end-of-one-side-in-rust",
  "every-end-of-a-long-write-in-rust",
  "every-end-at-a-file-that-is-kept-in-rust",
  "every-turn-at-a-file-that-is-kept-in-rust",
] as const

/** The terminal has a file of its own. */
const suites = partSuitesInRust.filter((suite) => suite !== terminalInRust)
for (const suite of suites) {
  testSeeds(suite, SEEDS)
  testFaults(suite, faultsForSeeds(suite, ONLY_IN_ORDERS))
}
testFaultsInOrders(ONLY_IN_ORDERS, partSearchesInRust, suites)
for (const name of SHORT_LISTS) testOrders(name, partSearchesInRust[name])
