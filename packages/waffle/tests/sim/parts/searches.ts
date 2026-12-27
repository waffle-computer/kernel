/** All lists of orders of the parts, and the faults that need them. */
import type { Search } from "../lock/scripted.ts"
import { epollSearchesOf } from "./epoll/orders.ts"
import { epoll } from "./epoll/suite.ts"
import { familySearchesOf } from "./families/orders.ts"
import { families } from "./families/suite.ts"
import { fastSearchesOf } from "./fast/orders.ts"
import { fastCalls } from "./fast/suite.ts"
import { fifoSearchesOf } from "./fifo/orders.ts"
import { fifo } from "./fifo/suite.ts"
import { fileLockSearches } from "./file-locks/orders.ts"
import { keptFileSearchesOf } from "./kept-files/orders.ts"
import { keptFiles } from "./kept-files/suite.ts"
import { maskSearchesOf } from "./mask/orders.ts"
import { mask } from "./mask/suite.ts"
import { pipeSearches } from "./pipe/orders.ts"
import { terminalSearchesOf } from "./terminal/orders.ts"
import { TerminalProperty } from "./terminal/properties.ts"
import { terminal } from "./terminal/suite.ts"

export const partSearches = {
  ...familySearchesOf(families),
  ...maskSearchesOf(mask),
  ...fastSearchesOf(fastCalls),
  ...pipeSearches,
  ...epollSearchesOf(epoll),
  ...fifoSearchesOf(fifo),
  ...fileLockSearches,
  ...keptFileSearchesOf(keptFiles),
  ...terminalSearchesOf(terminal),
} satisfies Readonly<Record<string, Search>>
type Name = keyof typeof partSearches

/** Those that take about ten seconds at the most. Together with the seeds they come to all rare states. */
export const SHORT_LISTS: readonly Name[] = [
  "families-at-wait",
  "families-after-exit",
  "families-before-sleep",
  "families-last-thread",
  "families-signal-wait",
  "every-turn-of-a-mask-change",
  "sent-while-it-is-held-back",
  "taken-over-in-a-fast-call",
  "every-end-of-a-fast-call",
  "every-turn-of-a-pipe",
  "every-turn-of-the-last-reader",
  "every-turn-of-a-write-that-tries",
  "every-end-of-a-write",
  "a-pipe-that-grows",
  "every-end-of-one-epoll-change",
  "every-end-of-a-dropped-watch",
  "every-end-of-a-wait-for-news",
  "short-visits-to-a-fifo",
  "every-turn-of-a-fifo-open",
  "every-end-of-a-fifo-open",
  "every-turn-of-two-file-locks",
  "every-turn-of-a-kept-file",
  "a-writer-that-sees-to-the-page",
  "every-stop-of-a-writer-without-room",
  "every-stop-of-the-page-in-its-first-look",
  "a-paste-longer-than-its-ring",
  "keys-after-the-output-is-stopped",
  "keys-while-the-settings-change",
  "keys-while-the-input-is-thrown-away",
  "a-terminal-shut-while-it-is-emptied",
  "input-thrown-away-during-a-read",
  "a-line-during-a-read",
  "a-read-out-of-time",
  "a-key-just-after-a-read-has-taken-some",
  "a-read-out-of-time-that-waits-for-the-lock",
  "every-end-of-a-shell",
]
/**
 * Seeds find this one with the check for the input. This list finds it with the check that lets a key pass which should have stopped the
 * output and was left out. So it says when that check lets too much pass.
 */
export const ALSO_IN_ORDERS = {
  mutant: "keys-before-an-interrupt-always-left-out",
  search: "keys-after-the-output-is-stopped",
  property: TerminalProperty.STOPS,
} as const
export const ONLY_IN_ORDERS = {
  "last-thread-blocks-an-earlier-signal": "families-last-thread",
  "signal-stays-with-a-thread-that-leaves": "families-signal-wait",
  "continued-child-reported-as-exited": "families-at-wait",
  "wait-ignores-the-pid": "families-after-exit",
  "looks-at-its-wake-word-after-the-answer": "families-before-sleep",
  "over-without-a-note": "families-every-end-of-exit",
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
  "more-room-without-a-note": "every-end-of-a-write",
  "added-watch-counted-without-a-note": "every-end-of-one-epoll-change",
  "one-shot-used-up-without-a-note": "every-end-of-a-wait-for-news",
  "fifo-asleep-after-a-visit": "every-turn-of-a-fifo-open",
  "fifo-open-counted-without-a-note": "every-end-of-a-fifo-open",
  "fifo-recovery-never-finishes": "every-end-of-a-fifo-open",
  "wait-remembered-after-it-is-over": "every-turn-of-two-file-locks",
  "nobody-looks-again-after-a-death": "every-end-of-a-lock-change",
  "row-used-again-without-a-note": "every-end-of-a-lock-change",
  "lock-counted-without-a-note": "every-end-of-a-lock-change",
  "every-group-without-a-shell-is-hung-up": "every-end-of-a-shell",
  "notes-of-the-page-forgotten-when-a-worker-ends": "a-writer-that-sees-to-the-page",
  "newer-size-forgotten": "a-writer-that-sees-to-the-page",
  "no-second-look-at-the-room": "every-stop-of-a-writer-without-room",
  "page-asks-who-is-left-after-its-last-look": "every-stop-of-the-page-in-its-first-look",
  "output-of-an-ended-writer-never-told": "every-end-of-a-writer",
  "keys-dropped-that-nobody-has-looked-at": "keys-while-the-input-is-thrown-away",
  "output-still-stopped-after-an-interrupt": "keys-after-the-output-is-stopped",
  "typed-over-keys-that-may-come-back": "a-paste-longer-than-its-ring",
  "keys-said-to-be-taken-before-it-counts": "a-paste-longer-than-its-ring",
  "page-not-told-of-room-for-the-rest-of-a-paste": "a-paste-longer-than-its-ring",
  "reader-with-some-keys-not-told-of-more": "a-read-out-of-time",
  "reader-off-its-list-and-not-told": "a-read-out-of-time",
  "reader-not-told-at-a-burial": "a-read-out-of-time",
  "read-ends-as-soon-as-its-input-is-gone": "input-thrown-away-during-a-read",
  "read-ends-with-nothing-although-keys-are-left": "input-thrown-away-during-a-read",
  "more-shown-than-typed-once-the-terminal-is-shut": "a-terminal-shut-while-it-is-emptied",
  "all-output-dropped-when-a-stopped-terminal-is-shut": "a-terminal-shut-while-it-is-emptied",
} satisfies Readonly<Record<string, Name>>
