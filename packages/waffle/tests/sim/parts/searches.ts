/** All lists of orders of the parts, and the faults that need them. */
import type { Search } from "../lock/scripted.ts"
import { epollSearchesOf } from "./epoll/orders.ts"
import { epoll } from "./epoll/suite.ts"
import { fastSearchesOf } from "./fast/orders.ts"
import { fastCalls } from "./fast/suite.ts"
import { fileLockSearches } from "./file-locks/orders.ts"
import { keptFileSearchesOf } from "./kept-files/orders.ts"
import { keptFiles } from "./kept-files/suite.ts"
import { maskSearchesOf } from "./mask/orders.ts"
import { mask } from "./mask/suite.ts"
import { pipeSearches } from "./pipe/orders.ts"

export const partSearches = {
  ...maskSearchesOf(mask),
  ...fastSearchesOf(fastCalls),
  ...pipeSearches,
  ...epollSearchesOf(epoll),
  ...fileLockSearches,
  ...keptFileSearchesOf(keptFiles),
} satisfies Readonly<Record<string, Search>>
type Name = keyof typeof partSearches

/** Those that take at most ten seconds. Together with the seeds they come to all rare states. */
export const SHORT_LISTS: readonly Name[] = [
  "every-turn-of-a-mask-change",
  "sent-while-it-is-held-back",
  "taken-over-in-a-fast-call",
  "every-end-of-a-fast-call",
  "every-turn-of-a-pipe",
  "every-turn-of-the-last-reader",
  "every-end-of-a-write",
  "a-pipe-that-grows",
  "every-end-of-one-epoll-change",
  "every-turn-of-two-file-locks",
]
export const ONLY_IN_ORDERS = {
  "only-the-first-thread-looks-at-a-signal-for-all": "every-turn-of-a-mask-change",
  "let-in-without-a-look-for-signals": "every-turn-of-a-mask-change",
  "called-before-the-word-changes": "every-turn-of-a-mask-change",
  "slept-without-a-second-look": "every-turn-of-a-mask-change",
  "looked-for-a-sender-before-the-mask-changed": "sent-while-it-is-held-back",
  "gives-back-a-lock-that-was-taken-over": "taken-over-in-a-fast-call",
  "goes-on-after-its-mark": "taken-over-in-a-fast-call",
  "counts-one-more-before-it-is-noted": "every-end-of-a-fast-call",
  "moved-to-a-block-only-up-to-the-end-of-the-ring": "a-pipe-that-grows",
  "block-taken-without-a-note": "every-end-of-a-write",
  "added-watch-counted-without-a-note": "every-end-of-one-epoll-change",
  "wait-remembered-after-it-is-over": "every-turn-of-two-file-locks",
  "nobody-looks-again-after-a-death": "every-end-of-a-lock-change",
  "row-used-again-without-a-note": "every-end-of-a-lock-change",
  "lock-counted-without-a-note": "every-end-of-a-lock-change",
} satisfies Readonly<Record<string, Name>>
