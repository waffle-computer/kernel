/** The suites and lists of orders of the lock and the parts, on the kernel's core. */
import type { AnySuite, Recipe, SuiteMutant, ThreadSuite } from "../engine.ts"
import { livesHostFaults } from "../lock/lives/faults.ts"
import { livesSearchesOf } from "../lock/lives/orders.ts"
import { lockLives } from "../lock/lives/suite.ts"
import type { Search } from "../lock/scripted.ts"
import { turnsHostFaults } from "../lock/turns/faults.ts"
import { turnSearchesOf } from "../lock/turns/orders.ts"
import { TurnProperty } from "../lock/turns/properties.ts"
import { lockTurns } from "../lock/turns/suite.ts"
import { restSearchesOf } from "../parts/disk-rest/orders.ts"
import { RestProperty } from "../parts/disk-rest/properties.ts"
import { diskRest } from "../parts/disk-rest/suite.ts"
import { epollSearchesOf } from "../parts/epoll/orders.ts"
import { epoll } from "../parts/epoll/suite.ts"
import { familySearchesOf } from "../parts/families/orders.ts"
import { families } from "../parts/families/suite.ts"
import { fastHostFaults } from "../parts/fast/faults.ts"
import { fastSearchesOf } from "../parts/fast/orders.ts"
import { fastCalls } from "../parts/fast/suite.ts"
import { fifoHostFaults } from "../parts/fifo/faults.ts"
import { fifoSearchesOf } from "../parts/fifo/orders.ts"
import { fifo } from "../parts/fifo/suite.ts"
import { fileLockSearchesOf } from "../parts/file-locks/orders.ts"
import { fileLocks } from "../parts/file-locks/suite.ts"
import { forkSignalSearchesOf } from "../parts/fork-signals/orders.ts"
import { forkSignals } from "../parts/fork-signals/suite.ts"
import { keptFileSearchesOf } from "../parts/kept-files/orders.ts"
import { keptFiles } from "../parts/kept-files/suite.ts"
import { maskHostFaults } from "../parts/mask/faults.ts"
import { maskSearchesOf } from "../parts/mask/orders.ts"
import { mask } from "../parts/mask/suite.ts"
import { openFileHostFaults } from "../parts/open-files/faults.ts"
import { openFileSearchesOf } from "../parts/open-files/orders.ts"
import { openFiles } from "../parts/open-files/suite.ts"
import { pipeSearchesOf } from "../parts/pipe/orders.ts"
import { pipe } from "../parts/pipe/suite.ts"
import { socketSearchesOf } from "../parts/socket/orders.ts"
import { socket } from "../parts/socket/suite.ts"
import { terminalHostFaults } from "../parts/terminal/faults.ts"
import { terminalSearchesOf } from "../parts/terminal/orders.ts"
import { TerminalProperty } from "../parts/terminal/properties.ts"
import { terminal } from "../parts/terminal/suite.ts"
import { kernelInRust } from "./build.ts"
import {
  leftWithoutANote,
  looksWithoutTheLock,
  onlyWokenEarly,
  wokenEarly,
} from "./disk-rest-faults.ts"
import { diskSuitesInRust } from "./disk-suites.ts"
import { neverWokenAgain } from "./family-faults.ts"
import {
  faultsInTypeScript,
  pageGivesUp,
  pageKeepsLock,
  RUST_CHANGES,
  RustFaults,
  stopsAnotherOne,
} from "./planted.ts"
import { SUFFIX } from "./suffix.ts"
import { terminalFaultsInCalls } from "./terminal-faults.ts"
import { InTypeScript } from "./typescript-faults.ts"

/** With the core, and with the faults that are planted in it and beside it. */
const inRust = <Plan>(suite: Recipe<Plan>, mutants: readonly SuiteMutant[]): ThreadSuite<Plan> => ({
  ...suite,
  name: suite.name + SUFFIX,
  mutants,
  changes: suite.changes.concat(RUST_CHANGES),
  wasm: kernelInRust,
})

export const lockLivesInRust = inRust(
  lockLives,
  RustFaults.LIVES.concat(faultsInTypeScript, pageKeepsLock, livesHostFaults),
)
/** Writers and waiters both use Rust to change the pair. JavaScript parks them on a busy lock. */
export const lockTurnsInRust = inRust(
  lockTurns,
  RustFaults.TURNS.concat(
    InTypeScript.WAITER,
    InTypeScript.PAGE_CHANGE,
    pageGivesUp,
    { ...stopsAnotherOne, caughtBy: TurnProperty.STOPPED },
    turnsHostFaults,
  ),
)
const familiesInRust = inRust(families, RustFaults.FAMILIES)
const maskInRust = inRust(mask, RustFaults.MASK.concat(maskHostFaults))
export const fastCallsInRust = inRust(
  fastCalls,
  RustFaults.FAST.concat(InTypeScript.FAST, InTypeScript.DISMISS, fastHostFaults),
)
const pipeInRust = inRust(pipe, RustFaults.PIPE.concat(InTypeScript.PIPE))
const epollInRust = inRust(epoll, RustFaults.EPOLL)
const fifoInRust = inRust(fifo, RustFaults.FIFO.concat(fifoHostFaults))
const fileLocksInRust = inRust(fileLocks, RustFaults.FILE_LOCKS)
const keptFilesInRust = inRust(keptFiles, RustFaults.KEPT_FILES)
const openFilesInRust = inRust(openFiles, RustFaults.OPEN_FILES.concat(openFileHostFaults))
export const forkSignalsInRust = inRust(forkSignals, RustFaults.FORK_SIGNALS)
export const socketInRust = inRust(socket, RustFaults.SOCKET)
export const terminalInRust = inRust(
  terminal,
  RustFaults.TERMINAL.concat(
    InTypeScript.TERMINAL,
    InTypeScript.TRY_UPDATE,
    terminalFaultsInCalls,
    { ...neverWokenAgain, caughtBy: TerminalProperty.GOES_ON },
    terminalHostFaults,
  ),
)
/** The volume suites know it too, and find it with a check of their own. */
const wakesNobody = RustFaults.DISK.filter(({ name }) => name === "change-does-not-wake-the-disk")
export const diskRestInRust = inRust(
  diskRest,
  RustFaults.DISK_REST.concat(
    wakesNobody.map((fault) => ({ ...fault, caughtBy: RestProperty.HEARD })),
    looksWithoutTheLock,
    leftWithoutANote,
  ),
)
/** Has a build of its own, so only the test of its fault uses it. */
export const restWokenEarly: typeof diskRestInRust = {
  ...diskRestInRust,
  name: `disk-rest-woken-early${SUFFIX}`,
  mutants: [onlyWokenEarly],
  changes: diskRestInRust.changes.concat(wokenEarly),
}
export const partSuitesInRust: readonly AnySuite[] = [
  maskInRust,
  familiesInRust,
  fastCallsInRust,
  pipeInRust,
  epollInRust,
  fifoInRust,
  fileLocksInRust,
  keptFilesInRust,
  openFilesInRust,
  forkSignalsInRust,
  socketInRust,
  terminalInRust,
]
const lockSuitesInRust: readonly AnySuite[] = [lockTurnsInRust, lockLivesInRust]
export const rustSuites = lockSuitesInRust.concat(
  partSuitesInRust,
  diskRestInRust,
  diskSuitesInRust,
)

const named = <Name extends string>(searches: Readonly<Record<Name, Search>>) =>
  Object.fromEntries(
    Object.entries(searches).map(([name, search]) => [name + SUFFIX, search]),
  ) as Readonly<Record<`${Name}${typeof SUFFIX}`, Search>>

export const lockSearchesInRust = named({
  ...turnSearchesOf(lockTurnsInRust),
  ...livesSearchesOf(lockLivesInRust),
})
export const partSearchesInRust = named({
  ...familySearchesOf(familiesInRust),
  ...maskSearchesOf(maskInRust),
  ...fastSearchesOf(fastCallsInRust),
  ...pipeSearchesOf(pipeInRust),
  ...epollSearchesOf(epollInRust),
  ...fifoSearchesOf(fifoInRust),
  ...fileLockSearchesOf(fileLocksInRust),
  ...keptFileSearchesOf(keptFilesInRust),
  ...openFileSearchesOf(openFilesInRust),
  ...forkSignalSearchesOf(forkSignalsInRust),
  ...socketSearchesOf(socketInRust),
  ...terminalSearchesOf(terminalInRust),
})
export const diskRestSearchesInRust = named(restSearchesOf(diskRestInRust))
export const wokenEarlySearchesInRust = named(restSearchesOf(restWokenEarly))
export const rustSearches: Readonly<Record<string, Search>> = {
  ...lockSearchesInRust,
  ...partSearchesInRust,
  ...diskRestSearchesInRust,
}
