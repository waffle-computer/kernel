/** The scripts of `../core/`, side by side, each in a process of its own and with one build of the core. */
import { join } from "node:path"
import { Core } from "../core/builds.ts"
import { MAKING, makingParts } from "../core/making-parts.ts"
import { PART, REFUSED, refusalParts } from "../core/refusal-cases.ts"
import { Engine, When } from "../runner/names.ts"
import { MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const checkedParts = (script: string, parts: readonly string[]) =>
  parts.map((part) => [script, Core.CHECKED, PART, part] as const)

/** Those that take longest come first, so that none of them is left at the end. */
const SCRIPTS: readonly (readonly [script: string, core: Core, ...given: string[]])[] = [
  ["second-module", Core.CHECKED],
  // Each part builds the core with its own faults and needs none of the other parts' builds.
  ...checkedParts(REFUSED, refusalParts).concat(checkedParts(MAKING, makingParts)),
  // It makes all builds in a clean checkout, and some of them again.
  ["fresh-modules", Core.RUST],
  // It builds the part for lanes, with and without its limit.
  ["lane-room", Core.RUST],
  ["lane-calls", Core.RUST],
  ["lane-sockets", Core.RUST],
  ["borders", Core.CHECKED],
  ["borders", Core.RUST],
  // Only this build stops before a load. The other cases need no such stop.
  ["borders", Core.LOADS, "makes free meanwhile"],
  [MAKING, Core.RUST],
  ["meeting", Core.CHECKED],
  ["waiting", Core.CHECKED],
  ["waiting", Core.RUST],
  ["memory-groups", Core.CHECKED],
  ["memory-groups", Core.RUST],
  // Only this build can be cut short.
  ["cut-burials", Core.CHECKED],
  ["next-worker", Core.CHECKED],
  ["next-worker", Core.RUST],
  ["page", Core.CHECKED],
  ["page", Core.RUST],
  ["talks", Core.CHECKED],
  ["talks", Core.RUST],
  ["like-linux", Core.CHECKED],
  ["like-linux", Core.RUST],
  ["polls", Core.CHECKED],
  ["polls", Core.RUST],
  ["messages", Core.RUST],
  // Random programs beside a Worker that saves what they change.
  ["hard-tests", Core.CHECKED, "disk"],
  ["disk-parts", Core.CHECKED],
  ["disk-parts", Core.RUST],
  ["disk-pages", Core.CHECKED],
  ["disk-pages", Core.LOADS],
  ["disk-pages", Core.RUST],
  ["disk-memory", Core.CHECKED],
  ["disk-memory", Core.LOADS],
  ["disk-memory", Core.RUST],
  ["disk-names", Core.CHECKED],
  ["disk-names", Core.LOADS],
  ["disk-names", Core.RUST],
  // And the Worker of a real page, in threads of their own.
  ["full-disk", Core.RUST],
  ["idle-disk", Core.CHECKED],
  ["idle-disk", Core.RUST],
  ["many-ask", Core.CHECKED],
  ["many-ask", Core.RUST],
  ["read-ahead", Core.CHECKED],
  ["read-ahead", Core.RUST],
  ["kept-file", Core.CHECKED],
  ["kept-file", Core.RUST],
  ["needs", Core.CHECKED],
  ["needs", Core.RUST],
  ["long-reads", Core.CHECKED],
  ["long-reads", Core.RUST],
  ["long-sends", Core.CHECKED],
  ["long-sends", Core.RUST],
  ["spare-blocks", Core.CHECKED],
  ["spare-blocks", Core.RUST],
  ["stream-waits", Core.CHECKED],
  ["stream-waits", Core.RUST],
  ["long-writes", Core.CHECKED],
  ["long-writes", Core.RUST],
  ["little-room", Core.CHECKED],
  ["little-room", Core.RUST],
  ["little-fills", Core.CHECKED],
  ["little-fills", Core.RUST],
  ["rooted", Core.CHECKED],
  ["rooted", Core.RUST],
  ["facts", Core.CHECKED],
  ["facts", Core.RUST],
  ["page-contents", Core.CHECKED],
  ["page-contents", Core.RUST],
  ["rights", Core.CHECKED],
  ["rights", Core.RUST],
  ["volumes", Core.CHECKED],
  ["proc-names", Core.CHECKED],
  ["proc-files", Core.CHECKED],
  ["file-rules", Core.CHECKED],
  ["file-rules", Core.RUST],
  ["wrong-calls", Core.CHECKED],
  ["wrong-calls", Core.RUST],
  ["ioctls", Core.CHECKED],
  ["ioctls", Core.RUST],
  ["second-names", Core.CHECKED],
  ["second-names", Core.RUST],
  ["shares", Core.CHECKED],
  ["shares", Core.RUST],
  ["repaired", Core.CHECKED],
  ["repaired", Core.RUST],
  ["fork-signals", Core.CHECKED],
  ["fork-signals", Core.RUST],
  ["epolls", Core.CHECKED],
  ["epolls", Core.RUST],
  ["nested-epolls", Core.CHECKED],
  ["nested-epolls", Core.RUST],
  ["only-changes", Core.CHECKED],
  ["only-changes", Core.RUST],
  ["watched", Core.CHECKED],
  ["watched", Core.RUST],
  ["many-watches", Core.CHECKED],
  ["many-watches", Core.RUST],
  ["masked", Core.CHECKED],
  ["masked", Core.RUST],
  ["events", Core.CHECKED],
  ["events", Core.RUST],
  ["process-files", Core.CHECKED],
  ["process-files", Core.RUST],
  ["terminal-waits", Core.CHECKED],
  ["terminal-waits", Core.RUST],
  ["terminal-input", Core.CHECKED],
  ["terminal-input", Core.RUST],
  ["terminal-names", Core.CHECKED],
  ["terminal-names", Core.RUST],
  ["times", Core.RUST],
  ["readers", Core.CHECKED],
  ["mid-look", Core.LOADS],
  ["closed-in-a-look", Core.LOADS],
  ["swapped", Core.CHECKED],
  ["swapped", Core.RUST],
  ["unsettled", Core.CHECKED],
  // Only this build stops at each store.
  ["typed-over", Core.CHECKED],
  ["broken-files", Core.CHECKED],
  ["broken-files", Core.RUST],
  ["broken-disk", Core.CHECKED],
  ["broken-disk", Core.RUST],
  ["broken-rows", Core.CHECKED],
  ["broken-rows", Core.RUST],
  ["thrown", Core.CHECKED],
  ["thrown", Core.RUST],
  // Only this build stops at each step.
  ["half-ended", Core.CHECKED],
  // A file and its name, two names at once, contents, and a long write that is whole several times. All its calls take minutes.
  [
    "repaired-twice",
    Core.CHECKED,
    "make a file",
    "rename a directory",
    "ftruncate to less",
    "write into a new file",
  ],
  ["proc-linux", Core.CHECKED],
  ["proc-linux", Core.RUST],
  ["proc-later", Core.CHECKED],
  ["proc-later", Core.RUST],
  ["proc-itself", Core.CHECKED],
  ["proc-itself", Core.RUST],
  ["proc-links", Core.CHECKED],
  ["proc-links", Core.RUST],
  ["page-bytes", Core.CHECKED],
  ["page-bytes", Core.RUST],
  ["long-renewals", Core.CHECKED],
  ["long-renewals", Core.RUST],
  // Only this build stops before the looks that take no lock.
  ["found-late", Core.LOADS],
  ["found-late", Core.CHECKED],
  ["found-late", Core.RUST],
  ["page-brings", Core.CHECKED],
  ["page-brings", Core.RUST],
  ["page-names", Core.CHECKED],
  ["page-names", Core.RUST],
]
const PARTS = new Map(
  SCRIPTS.map((row) => {
    const [script, core, ...given] = row
    return [`${[script].concat(given).join(" ")} with ${core}`, row]
  }),
)

async function runScript(run: TestRun): Promise<void> {
  const name = run.plan.part
  if (run.choose([{ name }]).length === 0) return
  const [script, core, ...given] = PARTS.get(name)!
  await run.test(name, async () => {
    const path = join(import.meta.dir, "../core", `${script}.ts`)
    const child = Bun.spawn([process.execPath, path].concat(given), {
      env: { ...process.env, LAB_CORE: core },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    run.log(out + errors)
    return code === 0 ? undefined : `It ended with ${code}\n${out}${errors}`
  })
}
const suite: Suite = {
  caseNames: () => PARTS.keys(),
  about:
    "Borders of the Rust core, calls that wait or are cut off, `poll`, `epoll`, sockets, watched files, those of the page, rules, long writes and renewals of files, `/proc`, volumes, names that the disk has, a second module, what its build refuses, and builds after an edit",
  engines: [Engine.Bun],
  kernels: ONLY_NEW,
  parts: Array.from(PARTS.keys()),
  limitMs: 5 * MINUTE_MS,
  makesManyMemories: true,
  when: When.Night,
  run: runScript,
}
export default suite
