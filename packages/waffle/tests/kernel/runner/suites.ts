/** All suites. A new one needs a line here and a file in `../suites/`, or in `../../page/` beside the tests of its subject. */
import abuse from "../suites/abuse.ts"
import brokenCall from "../suites/broken-call.ts"
import cPrograms from "../suites/c-programs.ts"
import clocks from "../suites/clocks.ts"
import compare from "../suites/compare.ts"
import contract from "../suites/contract.ts"
import coreScripts from "../suites/core-scripts.ts"
import costs from "../suites/costs.ts"
import crash from "../suites/crash.ts"
import cutOff from "../suites/cut-off.ts"
import faults from "../suites/faults.ts"
import foreign from "../suites/foreign.ts"
import foreignLong from "../suites/foreign-long.ts"
import foreignSizes from "../suites/foreign-sizes.ts"
import forkTool from "../suites/fork-tool.ts"
import forks from "../suites/forks.ts"
import hostCalls from "../suites/host-calls.ts"
import hostile from "../suites/hostile.ts"
import kills from "../suites/kills.ts"
import lanes from "../suites/lanes.ts"
import late from "../suites/late.ts"
import mappedDisk from "../suites/mapped-disk.ts"
import memoryFiles from "../suites/memory-files.ts"
import noMemory from "../../page/processes/no-memory.ts"
import pageCalls from "../suites/page-calls.ts"
import pageLife from "../suites/page-life.ts"
import olderWorkspace from "../suites/older-workspace.ts"
import onLinux from "../suites/on-linux.ts"
import packaged from "../suites/package.ts"
import pagePlaces from "../../page/page-life/places.ts"
import pageStore from "../../page/store/suite.ts"
import pageTabs from "../suites/page-tabs.ts"
import preview from "../suites/preview.ts"
import programs from "../suites/programs.ts"
import runnerCheck from "../suites/runner-check.ts"
import scripts from "../suites/scripts.ts"
import sleepers from "../suites/sleepers.ts"
import speed from "../suites/speed.ts"
import tabs from "../suites/tabs.ts"
import takeover from "../suites/takeover.ts"
import terminals from "../suites/terminals.ts"
import threads from "../suites/threads.ts"
import underPath from "../suites/under-path.ts"
import viteApp from "../suites/vite-app.ts"
import written from "../suites/written.ts"
import type { Suite } from "./suite.ts"

export const SUITES: Readonly<Record<string, Suite>> = {
  package: packaged,
  "under-path": underPath,
  "vite-app": viteApp,
  programs,
  "c-programs": cPrograms,
  "cut-off": cutOff,
  "no-memory": noMemory,
  scripts,
  terminals,
  threads,
  lanes,
  late,
  "mapped-disk": mappedDisk,
  "memory-files": memoryFiles,
  tabs,
  takeover,
  kills,
  crash,
  "page-store": pageStore,
  "older-workspace": olderWorkspace,
  abuse,
  "broken-call": brokenCall,
  hostile,
  faults,
  foreign,
  "foreign-long": foreignLong,
  "foreign-sizes": foreignSizes,
  forks,
  "fork-tool": forkTool,
  clocks,
  contract,
  "core-scripts": coreScripts,
  sleepers,
  compare,
  written,
  "on-linux": onLinux,
  "host-calls": hostCalls,
  costs,
  "page-calls": pageCalls,
  "page-life": pageLife,
  "page-places": pagePlaces,
  "page-tabs": pageTabs,
  preview,
  speed,
  "runner-check": runnerCheck,
}
/** Those that somebody may ask for. */
export const listed = Object.keys(SUITES).filter((name) => !SUITES[name]!.isHidden)
