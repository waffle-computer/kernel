/** The suites and lists of orders that also run on the kernel's core in Rust. */
import type { AnySuite, SuiteMutant, ThreadSuite } from "../engine.ts"
import { livesSearchesOf, livesSearchesOfRust } from "../lock/lives/orders.ts"
import { lockLives, planInRust } from "../lock/lives/suite.ts"
import type { Search } from "../lock/scripted.ts"
import { turnSearchesOf } from "../lock/turns/orders.ts"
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
import { faultsInTypeScript, RUST_CHANGES, RustFaults } from "./planted.ts"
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
  ...inRust(lockLives, RustFaults.LIVES.concat(faultsInTypeScript)),
  plan: planInRust,
} satisfies typeof lockLives
/** Writers have the core in TypeScript, because only that one steps aside. Those who wait for them have the one in Rust. */
export const lockTurnsInRust = inRust(lockTurns, RustFaults.TURNS.concat(InTypeScript.WAITER))
const familiesInRust = inRust(families, RustFaults.FAMILIES)
const maskInRust = inRust(mask, RustFaults.MASK)
const fastCallsInRust = inRust(
  fastCalls,
  RustFaults.FAST.concat(InTypeScript.FAST, InTypeScript.PAGE_FAST, InTypeScript.DISMISS),
)
const pipeInRust: typeof pipe = {
  ...inRust(pipe, RustFaults.PIPE.concat(InTypeScript.PIPE)),
  sometimes: pipe.sometimes.concat(BEGAN_ANEW),
}
const epollInRust = inRust(epoll, RustFaults.EPOLL)
const fifoInRust = inRust(fifo, RustFaults.FIFO.concat(stuckBurial))
const fileLocksInRust = inRust(fileLocks, RustFaults.FILE_LOCKS)
const keptFilesInRust = inRust(keptFiles, RustFaults.KEPT_FILES)
/** Only this core is told of sockets here, see `parts/socket/suite.ts`. */
const socketInRust = inRust(socket, RustFaults.SOCKET)
export const terminalInRust = inRust(
  terminal,
  RustFaults.TERMINAL.concat(InTypeScript.TERMINAL, InTypeScript.TRY_UPDATE, terminalFaultsInCalls),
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
  ...socketSearchesOf(socketInRust),
  ...terminalSearchesOf(terminalInRust),
})
export const rustSearches: Readonly<Record<string, Search>> = {
  ...lockSearchesInRust,
  ...partSearchesInRust,
}
