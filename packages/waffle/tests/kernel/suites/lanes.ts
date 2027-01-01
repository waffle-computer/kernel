/** Programs that run in a Worker of their own without the kernel's tables, and scripts there that attack the kernel. */
import { EXEC_CASES } from "../cases/exec-cases.ts"
import { FILE_CASES } from "../cases/file-cases.ts"
import { PROC_CASES } from "../cases/proc-cases.ts"
import { STARTER_CASES } from "../cases/starter-cases.ts"
import { VFORK_CASES } from "../cases/vfork-cases.ts"
import { CASES } from "../cases/shell-cases.ts"
import {
  ATTACK_SCRIPT,
  attacks,
  CALL_CASES,
  HARM_CASES,
  LANE_CASES,
  RINGER,
} from "../../../../../lab/threads/lane/cases.ts"
import type { ScriptCase } from "../../programs/case.ts"
import { RANG } from "../../programs/lane/cases.ts"
import { programsOf } from "../hosts/machine.ts"
import { costSides, measureCosts } from "../lane/costs.ts"
import { openFirst } from "../lane/first-open.ts"
import { checkRealm } from "../lane/realm.ts"
import { startStrangers } from "../lane/strangers.ts"
import { endWorkers, KILLED_FROM_OUTSIDE } from "../lane/worker-ends.ts"
import { cPrograms, findCases } from "../runner/areas.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { joins, JOINED } from "../worker/threaded.ts"
import {
  type Groups,
  named,
  print,
  runInPage,
  type Script,
  withNewLibrary,
} from "./script-cases.ts"

/** Programs that never fork, so all of them can run behind a lane. */
const PLAIN =
  "cat clear cp echo env find grep head ls mkdir rm seq sha256sum sort wc which rg".split(" ")
const ATTACKS = 20
/** The folder in `tests/programs` with programs that wait for another process in every way. */
const AREA = "lane"
/** The one with programs that find their files through the root directory among their descriptors. */
const FOREIGN = "other-toolchains"
/** This part runs only when somebody asks for it. */
const COSTS = "costs"
/** The Worker that answers is ended by the page. */
const ENDS = "ends"
/** What a program opens has to come from the disk or the page. */
const FIRST = "first"
/** Nobody has compiled what a program starts. */
const STRANGERS = "strangers"
/** What a browser gives to the Worker of a program. */
const REALM = "realm"
/** After each attack the kernel must still work. */
const ALIVE: Script = ["echo still here; ls /usr/bin | wc -l > /dev/null", "still here\n"]
/** The image has no `chmod`, but a copy may run like what it was copied from. */
const brought = (bytes: Uint8Array): string => `cp /usr/bin/clear x; ${print(bytes)} >x`
/** What `env` goes on as, and `starts` starts, has threads and comes from outside, so it has no lane. */
const GOES_ON: Script = [`${brought(joins)}; env ./x; echo $?; rm x`, `${JOINED}\n`]
const STARTS: Script = [`${brought(joins)}; starts ./x; rm x`, `exit ${JOINED}\n`]
/** What `heap.c` prints. Only behind a lane can it see how often the engine has made its memory larger. */
const HEAP = ["the last pages: 4096", "ENOMEM: 1", "right behind the end: EFAULT"]
  .map((line) => `${line}\n`)
  .join("")
interface Part {
  /** The programs that run behind a lane. */
  readonly lanes: readonly string[]
  readonly groups: Groups
  /** Those that only programs of the new C library pass. */
  readonly needNewLibrary?: Groups
}
const PARTS: Readonly<Record<string, Part>> = {
  plain: {
    lanes: PLAIN,
    groups: {
      shell: CASES,
      files: FILE_CASES,
      proc: PROC_CASES,
      "with threads": [GOES_ON],
    },
    // In `starter`, `env` has a lane and goes on as a shell that has none, and the other way round.
    needNewLibrary: { exec: EXEC_CASES, vfork: VFORK_CASES, starter: STARTER_CASES },
  },
  scripts: { lanes: ["jsguest"], groups: { scripts: LANE_CASES } },
  heap: {
    lanes: ["heap-lane"],
    groups: {
      heap: [
        ["heap", HEAP],
        ["heap-lane", `${HEAP}the adapter's bytes in each block: 1\ngrown at most 40 times: 1\n`],
      ],
    },
  },
  calls: { lanes: ["jsguest", "costs-lane"], groups: { calls: CALL_CASES } },
  attacks: {
    lanes: ["jsguest"],
    groups: {
      attacks: attacks(ATTACKS).flatMap((script): Script[] => [[script, ""], ALIVE]),
      harm: HARM_CASES,
      afterwards: LANE_CASES,
    },
  },
}
/** JavaScript that computes makes no call which could hold it. Whoever stops it hears of that all the same. */
const HELD: Script = [`stops jsguest -e 'os.write("up"); for (;;);'`, "stopped by 19\nended by 9\n"]
/** The Worker that answers never runs out of calls meanwhile. */
const HELD_BESIDE: Script = [
  `jsguest -e 'for (;;) os.isReady(1);' & ${HELD[0]}; kill -9 $!`,
  HELD[1],
]
/** A stopped program ends by a signal once it goes on, however late that is. No other program has to do with that. */
const KEPT: Script = [
  "ends wait epoll & one=$!; ends wait eventfd & other=$!; sleep 0.5; kill -STOP $one; kill $one; sleep 8; kill -CONT $one; wait $one; echo $?; kill $other; wait $other; echo $?",
  "143\n143\n",
]
/** The call at the beginning is for the Worker that answers: from then on it sleeps for as long as nothing rings. */
const QUIET = ["for (;;);", "return new Promise(() => {})"].map(
  (rest) => `jsguest -e 'os.write(""); ${rest}'`,
)
/** On a new page the first script waits until its program is compiled, and the alarm could ring before that. */
const COMPILED = "jsguest -e 0"
const RUNG = QUIET.flatMap((command): Script[] => [
  [`${COMPILED}; rings wait ${command}`, RANG.waits],
  [`${COMPILED}; rings read ${command}`, RANG.reads],
])
const ROOTS: Script = [
  `echo notes >notes; echo given >given; PATH=${programsOf(FOREIGN)}:$PATH; reads /work/notes 3<&-; reads /work/notes 3 3<given`,
  "/work/notes: notes\n/work/notes: notes\n3: given\n",
]
/** The cases of `AREA`, whose programs all have a lane. */
async function programsPart(): Promise<Part> {
  const cases = await findCases([`${AREA}/`])
  const withPath = ([script, out, status]: Script): Script => [
    `PATH=${programsOf(AREA)}:$PATH; ${script}`,
    out,
    status,
  ]
  const scripts = cases.map(({ each }) => {
    const { script, out, status } = each as ScriptCase
    return withPath([script, out, status])
  })
  return {
    lanes: cPrograms(cases)
      .map(({ name }) => name)
      .concat("jsguest", `${FOREIGN}.reads`),
    groups: {
      [AREA]: scripts,
      killed: [withPath(KILLED_FROM_OUTSIDE)],
      held: [HELD, HELD_BESIDE, KEPT].map(withPath),
      rung: RUNG.map(withPath),
      "with threads": [withPath(STARTS)],
      roots: [ROOTS],
    },
  }
}

/** `late ring` forks, which no program behind a lane can. `first.c` has a case for what it shows. */
const FORKS = "late ring"
async function lateCases(): Promise<string[]> {
  const { CASES } = await import("../../../../../lab/late/cases.ts")
  return CASES.filter(([, , script]) => !script.includes(FORKS)).map(([name]) => name)
}
const suite: Suite = {
  about: "Programs in Workers without the kernel's tables, and attacks from there",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(PARTS).concat("programs", FIRST, STRANGERS, REALM, ENDS, COSTS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  // These two parts ask the page for files and let it vouch for programs.
  site: (_kernel, part) => (part === FIRST || part === STRANGERS ? Site.Late : Site.New),
  compares: (wanted) => (wanted.includes(COSTS) ? costSides(wanted) : []),
  guests: async () =>
    kernelGuests(
      ...USUAL,
      "jsguest",
      "jsnamed",
      "costs",
      "costs-lane",
      "late",
      "heap",
      "heap-lane",
    ).concat(cPrograms(await findCases([`${AREA}/`, `${FOREIGN}/`]))),
  async run(run: TestRun): Promise<void> {
    const { part } = run.plan
    if (part === COSTS) return run.plan.wanted.includes(COSTS) ? measureCosts(run) : undefined
    if (part === STRANGERS) return startStrangers(run)
    if (part === REALM) return checkRealm(run)
    const { lanes, groups, needNewLibrary = {} } = PARTS[part] ?? (await programsPart())
    if (part === FIRST) return openFirst(run, lanes, programsOf(AREA), await lateCases())
    if (part === ENDS)
      return endWorkers(run, lanes, programsOf(AREA), { scripts: groups[AREA]!, ringer: RINGER })
    const chosen = withNewLibrary(run, groups, needNewLibrary)
    await runInPage(run, named(part, chosen), async () => {
      const page = await KernelPage.open(run)
      await page.boot({ workers: 3, warm: 2, runners: 2, host: { lanes } })
      const attack = Array.from(new TextEncoder().encode(ATTACK_SCRIPT))
      await page.call("put", "/work/attack.js", attack)
      return page
    })
  },
}
export default suite
