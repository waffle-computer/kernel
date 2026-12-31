/** The suites and lists of orders that also run on the kernel's core in Rust. */
import type { AnySuite, SuiteMutant, ThreadSuite } from "../engine.ts"
import { Source } from "../lock/changes.ts"
import { livesSearchesOf, livesSearchesOfRust } from "../lock/lives/orders.ts"
import { lockLives, planInRust } from "../lock/lives/suite.ts"
import type { Search } from "../lock/scripted.ts"
import { turnSearchesOf } from "../lock/turns/orders.ts"
import { TurnProperty } from "../lock/turns/properties.ts"
import { lockTurns } from "../lock/turns/suite.ts"
import { epollSearchesOf } from "../parts/epoll/orders.ts"
import { epoll } from "../parts/epoll/suite.ts"
import { familySearchesOf } from "../parts/families/orders.ts"
import { families } from "../parts/families/suite.ts"
import { fastSearchesOf } from "../parts/fast/orders.ts"
import { fastCalls } from "../parts/fast/suite.ts"
import { stuckBurial } from "../parts/fifo/faults.ts"
import { fifoSearchesOf } from "../parts/fifo/orders.ts"
import { fifo } from "../parts/fifo/suite.ts"
import { fileLockSearchesOf } from "../parts/file-locks/orders.ts"
import { fileLocks } from "../parts/file-locks/suite.ts"
import { forkSignalSearchesOf } from "../parts/fork-signals/orders.ts"
import { forkSignals } from "../parts/fork-signals/suite.ts"
import { keptFileSearchesOf } from "../parts/kept-files/orders.ts"
import { keptFiles } from "../parts/kept-files/suite.ts"
import { maskSearchesOf } from "../parts/mask/orders.ts"
import { mask } from "../parts/mask/suite.ts"
import { BEGAN_ANEW } from "../parts/pipe/beginnings.ts"
import { pipeSearchesOf, pipeSearchesOfRust } from "../parts/pipe/orders.ts"
import { pipe } from "../parts/pipe/suite.ts"
import { socketSearchesOf } from "../parts/socket/orders.ts"
import { socket } from "../parts/socket/suite.ts"
import { terminalSearchesOf } from "../parts/terminal/orders.ts"
import { terminal } from "../parts/terminal/suite.ts"
import { kernelInRust } from "./build.ts"
import { diskSuitesInRust } from "./disk-suites.ts"
import {
  faultsInTypeScript,
  pageGivesUp,
  pageKeepsLock,
  RUST_CHANGES,
  RustFaults,
} from "./planted.ts"
import { sharedFaults, silentRecovery } from "./shared-faults.ts"
import { SUFFIX } from "./suffix.ts"
import { terminalFaultsInCalls } from "./terminal-faults.ts"
import { InTypeScript } from "./typescript-faults.ts"

/** With the same rules and program. Only the core is another one, and the faults are planted there. */
const inRust = <Plan>(
  suite: ThreadSuite<Plan>,
  mutants: readonly SuiteMutant[],
): ThreadSuite<Plan> => ({
  ...suite,
  name: suite.name + SUFFIX,
  mutants,
  changes: suite.changes.concat(RUST_CHANGES),
  wasm: kernelInRust,
})

export const lockLivesInRust = {
  ...inRust(
    lockLives,
    RustFaults.LIVES.concat(
      faultsInTypeScript,
      pageKeepsLock,
      sharedFaults(
        lockLives,
        "given-up-while-one-is-gone-with-the-lock",
        "given-up-after-a-short-first-wait",
        "given-up-without-a-second-wait",
        "given-up-and-nothing-inherited",
        "undone-before-its-end",
        "asks-and-goes-on",
      ),
    ),
  ),
  program: Source.LIVES,
  plan: planInRust,
} satisfies typeof lockLives
/** Writers and waiters both use Rust to change the pair. JavaScript parks them on a busy lock. */
export const lockTurnsInRust = inRust(
  lockTurns,
  RustFaults.TURNS.concat(
    InTypeScript.WAITER,
    InTypeScript.PAGE_CHANGE,
    silentRecovery,
    pageGivesUp,
    {
      ...sharedFaults(lockLivesInRust, "another-one-told-to-stop")[0]!,
      caughtBy: TurnProperty.STOPPED,
    },
    sharedFaults(
      lockTurns,
      "wait-noted-in-two-steps",
      "taken-from-one-at-work",
      "sleeps-and-the-lock-does-not-say-so",
      "wait-of-others-taken-back",
      "wait-without-an-end",
      "others-who-sleep-passed-over",
      "page-asks-and-the-lock-does-not-say-so",
      "told-to-stop-and-keeps-the-lock",
    ),
  ),
)
const familiesInRust = inRust(families, RustFaults.FAMILIES)
const maskInRust = inRust(
  mask,
  RustFaults.MASK.concat(sharedFaults(mask, "slept-without-a-second-look")),
)
export const fastCallsInRust = inRust(
  fastCalls,
  RustFaults.FAST.concat(
    InTypeScript.FAST,
    InTypeScript.PAGE_FAST,
    InTypeScript.DISMISS,
    sharedFaults(fastCalls, "asks-and-goes-on"),
  ),
)
const pipeInRust: typeof pipe = {
  ...inRust(pipe, RustFaults.PIPE.concat(InTypeScript.PIPE)),
  sometimes: pipe.sometimes.concat(BEGAN_ANEW),
}
const epollInRust = inRust(epoll, RustFaults.EPOLL)
const fifoInRust = inRust(fifo, RustFaults.FIFO.concat(stuckBurial))
const fileLocksInRust = inRust(fileLocks, RustFaults.FILE_LOCKS)
const keptFilesInRust = inRust(keptFiles, RustFaults.KEPT_FILES)
/** Only this core gives a child the signals of its group. */
const forkSignalsInRust = inRust(forkSignals, RustFaults.FORK_SIGNALS)
/** Only this core is told of sockets here, see `parts/socket/suite.ts`. */
export const socketInRust = inRust(socket, RustFaults.SOCKET)
export const terminalInRust = inRust(
  terminal,
  RustFaults.TERMINAL.concat(
    InTypeScript.TERMINAL,
    InTypeScript.TRY_UPDATE,
    terminalFaultsInCalls,
    sharedFaults(
      terminal,
      "page-asks-who-is-left-after-its-last-look",
      "sleeps-for-another-word-until-its-time-is-over",
      "sleeps-for-another-word-without-an-end",
    ),
  ),
)
export const partSuitesInRust: readonly AnySuite[] = [
  maskInRust,
  familiesInRust,
  fastCallsInRust,
  pipeInRust,
  epollInRust,
  fifoInRust,
  fileLocksInRust,
  keptFilesInRust,
  forkSignalsInRust,
  socketInRust,
  terminalInRust,
]
const lockSuitesInRust: readonly AnySuite[] = [lockTurnsInRust, lockLivesInRust]
/** They need Rust's compiler, so they only run when somebody asks for them by name. */
export const rustSuites = lockSuitesInRust.concat(partSuitesInRust, diskSuitesInRust)

const named = <Name extends string>(searches: Readonly<Record<Name, Search>>) =>
  Object.fromEntries(
    Object.entries(searches).map(([name, search]) => [name + SUFFIX, search]),
  ) as Readonly<Record<`${Name}${typeof SUFFIX}`, Search>>

export const lockSearchesInRust = named({
  ...turnSearchesOf(lockTurnsInRust),
  ...livesSearchesOf(lockLivesInRust),
  ...livesSearchesOfRust(lockLivesInRust),
})
export const partSearchesInRust = named({
  ...familySearchesOf(familiesInRust),
  ...maskSearchesOf(maskInRust),
  ...fastSearchesOf(fastCallsInRust),
  ...pipeSearchesOf(pipeInRust),
  ...pipeSearchesOfRust(pipeInRust),
  ...epollSearchesOf(epollInRust),
  ...fifoSearchesOf(fifoInRust),
  ...fileLockSearchesOf(fileLocksInRust),
  ...keptFileSearchesOf(keptFilesInRust),
  ...forkSignalSearchesOf(forkSignalsInRust),
  ...socketSearchesOf(socketInRust),
  ...terminalSearchesOf(terminalInRust),
})
export const rustSearches: Readonly<Record<string, Search>> = {
  ...lockSearchesInRust,
  ...partSearchesInRust,
}
