import {
  faultsForSeeds,
  testFaultInOrders,
  testFaultsInOrders,
  testOrders,
} from "../lock/order-tests.ts"
import { TerminalProperty } from "../parts/terminal/properties.ts"
import { testFaults, testSeeds } from "../seed-tests.ts"
import { partSearchesInRust, terminalInRust } from "./suites.ts"

// A file of its own, because it takes about as long as the other parts together, and the files run side by side.

/** So many that a change of the kernel, which gives every seed another run, still leaves some for each rare state. */
const SEEDS = 500
/** Which list finds what hardly any seed comes to. */
const ONLY_IN_ORDERS = {
  "page-asks-who-is-left-after-its-last-look": "every-stop-of-the-page-in-its-first-look-in-rust",
  "read-ends-as-soon-as-its-input-is-gone": "input-thrown-away-during-a-read-in-rust",
  "read-ends-with-nothing-although-keys-are-left":
    "a-read-out-of-time-that-waits-for-the-lock-in-rust",
  "every-group-without-a-shell-is-hung-up": "every-end-of-a-shell-in-rust",
  "notes-of-the-page-forgotten-when-a-worker-ends": "a-writer-that-sees-to-the-page-in-rust",
  "newer-size-forgotten": "a-writer-that-sees-to-the-page-in-rust",
  "no-second-look-at-the-room": "every-stop-of-a-writer-without-room-in-rust",
  "output-of-an-ended-writer-never-told": "every-end-of-a-writer-in-rust",
  "keys-dropped-that-nobody-has-looked-at": "keys-while-the-input-is-thrown-away-in-rust",
  "output-still-stopped-after-an-interrupt": "keys-after-the-output-is-stopped-in-rust",
  "typed-over-keys-that-may-come-back": "a-paste-longer-than-its-ring-in-rust",
  "keys-said-to-be-taken-before-it-counts": "a-paste-longer-than-its-ring-in-rust",
  "page-not-told-of-room-for-the-rest-of-a-paste": "a-paste-longer-than-its-ring-in-rust",
  "more-shown-than-typed-once-the-terminal-is-shut": "a-terminal-shut-while-it-is-emptied-in-rust",
  "all-output-dropped-when-a-stopped-terminal-is-shut":
    "a-terminal-shut-while-it-is-emptied-in-rust",
  "reader-with-some-keys-not-told-of-more": "a-read-out-of-time-in-rust",
  "reader-off-its-list-and-not-told": "a-read-out-of-time-in-rust",
  "reader-not-told-at-a-burial": "a-read-out-of-time-in-rust",
  "page-not-told-again-when-a-worker-ends": "a-paste-longer-than-its-ring-in-rust",
  "line-ends-a-read-that-asks-for-more": "a-line-during-a-read-in-rust",
  "read-gives-up-after-its-wait-for-the-lock": "a-read-out-of-time-that-waits-for-the-lock-in-rust",
} as const
/**
 * Seeds find this one with the check for the input. This list finds it with the check that lets a key pass which should have stopped the
 * output and was left out. So it says when that check lets too much pass.
 */
const ALSO_IN_ORDERS = {
  mutant: "keys-before-an-interrupt-always-left-out",
  search: "keys-after-the-output-is-stopped-in-rust",
  property: TerminalProperty.STOPS,
} as const
/** Those that take less than a minute. */
const SHORT_LISTS = [
  "a-writer-that-sees-to-the-page-in-rust",
  "every-stop-of-the-page-in-its-first-look-in-rust",
  "a-paste-longer-than-its-ring-in-rust",
  "keys-after-the-output-is-stopped-in-rust",
  "keys-while-the-settings-change-in-rust",
  "keys-while-the-input-is-thrown-away-in-rust",
  "a-terminal-shut-while-it-is-emptied-in-rust",
  "input-thrown-away-during-a-read-in-rust",
  "a-line-during-a-read-in-rust",
  "a-read-out-of-time-in-rust",
  "a-key-just-after-a-read-has-taken-some-in-rust",
  "a-read-out-of-time-that-waits-for-the-lock-in-rust",
  "every-end-of-a-shell-in-rust",
] as const
const LONG_LIST = "every-stop-of-a-writer-without-room-in-rust"

testSeeds(terminalInRust, SEEDS)
testFaults(terminalInRust, faultsForSeeds(terminalInRust, ONLY_IN_ORDERS))
testFaultsInOrders(ONLY_IN_ORDERS, partSearchesInRust, [terminalInRust])
const { mutant, search, property } = ALSO_IN_ORDERS
testFaultInOrders(mutant, search, partSearchesInRust[search], property)
for (const name of SHORT_LISTS) testOrders(name, partSearchesInRust[name])
// All of these orders take more than a minute.
testOrders(LONG_LIST, partSearchesInRust[LONG_LIST], 7)
