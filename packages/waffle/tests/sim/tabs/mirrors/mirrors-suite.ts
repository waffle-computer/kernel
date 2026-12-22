import { join } from "node:path"
import { StorageParkPolicy } from "../../../../vfs/ownership/page-lifecycle.ts"
import { PRESENCE_REVISION } from "../../../../vfs/ownership/presence-protocol.ts"
import { buildProgram, Engine, fc, TICKS_PER_MS, type Suite, type World } from "../../simulator.ts"
import type * as kernelProgram from "../light-kernel-program.ts"
import { leaveAll, settle, SettleRule } from "../settling.ts"
import type { Tab, TabKind } from "../tab.ts"
import { GrantMode } from "./desk-protocol.ts"
import type * as mirrorProgram from "./mirror-page-program.ts"
import { MirrorRule, MirrorWitness } from "./mirror-rules.ts"
import { MirrorsSite, type TerminalKind } from "./mirrors-site.ts"

const PAGE = join(import.meta.dir, "mirror-page-program.ts")
const KERNEL = join(import.meta.dir, "..", "light-kernel-program.ts")
const OWNERSHIP = join(import.meta.dir, "../../../../vfs/ownership")
const REGISTRY = join(OWNERSHIP, "view-registry.ts")
const MIRROR = join(OWNERSHIP, "terminal-mirror.ts")
const SHARE = join(OWNERSHIP, "terminal-share.ts")

/** Once nothing goes wrong any more, every view shows all output, and all input arrives. */
const CATCHES_UP = "mirrors.catches-up"

/** What happens to a terminal, to a page that shows it, or to a page as a whole. */
const Act = {
  EMIT: "emit",
  OPEN_TERMINAL: "open-terminal",
  CLOSE_TERMINAL: "close-terminal",
  /** The program behind the terminal reads some of what was typed. */
  ROOM: "room",
  GRANT: "grant",
  TYPE_LOCALLY: "type-locally",
  RESIZE_LOCALLY: "resize-locally",
  TYPE: "type",
  /** The user types just when the leading page changes what the terminal may be used for. */
  TYPE_AT_GRANT: "type-at-grant",
  RESIZE: "resize",
  PAUSE_READER: "pause-reader",
  RESUME_READERS: "resume-readers",
  DETACH: "detach",
  DISCONNECT: "disconnect",
  /** The user looks at something else than this tab, or at it again. */
  HIDE: "hide",
  SHOW: "show",
  SUSPEND: "suspend",
  STALL: "stall",
  CLOSE_TAB: "close-tab",
  OPEN_TAB: "open-tab",
} as const
type Act = (typeof Act)[keyof typeof Act]

interface Step {
  readonly act: Act
  /** Which of the terminals, panes or tabs, counted round. */
  readonly which: number
  readonly detail: number
  readonly waitMs: number
}

interface MirrorsInput {
  readonly engine: Engine
  readonly parks: readonly StorageParkPolicy[]
  readonly terminal: TerminalKind
  readonly steps: readonly Step[]
}

const MOST_TABS = 4
const MOST_TERMINALS = 3
/** Enough for a page to start its runtime, and for another to follow it. */
const START_MS = 4_000
const CATCH_UP_MS = 20_000
const LOOK_MS = 250
const TOKENS = [1, 5, 12, 40]
const TYPED = [3, 40, 9_000]
/** More than anyone types here. The input of a run is JSON, which has no `Infinity`. */
const AMPLE = 1_000_000
const ROOMS = [1, 50, 7_000, AMPLE]
const COLS = [80, 100, 132]
const SLOW_MS = [0, 0, 7, 120]
/** One change, or several at once: a view may have gone through a grant that it never used. */
const GRANTS: readonly (readonly GrantMode[])[] = [
  [GrantMode.WATCH],
  [GrantMode.WRITE],
  [GrantMode.NONE],
  [GrantMode.WATCH, GrantMode.WRITE],
  [GrantMode.NONE, GrantMode.WRITE],
  [GrantMode.WATCH, GrantMode.WRITE],
]

const acts = fc.oneof(
  { weight: 10, arbitrary: fc.constant(Act.EMIT) },
  { weight: 6, arbitrary: fc.constant(Act.TYPE) },
  { weight: 4, arbitrary: fc.constantFrom(Act.PAUSE_READER, Act.RESUME_READERS) },
  { weight: 4, arbitrary: fc.constantFrom(Act.GRANT, Act.ROOM, Act.TYPE_AT_GRANT) },
  {
    weight: 3,
    arbitrary: fc.constantFrom(Act.RESIZE, Act.RESIZE_LOCALLY, Act.TYPE_LOCALLY),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom(Act.OPEN_TERMINAL, Act.CLOSE_TERMINAL, Act.DETACH, Act.DISCONNECT),
  },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      Act.HIDE,
      Act.SHOW,
      Act.SHOW,
      Act.SUSPEND,
      Act.STALL,
      Act.CLOSE_TAB,
      Act.OPEN_TAB,
    ),
  },
)
const step: fc.Arbitrary<Step> = fc.record({
  act: acts,
  which: fc.nat(5),
  detail: fc.nat(19),
  waitMs: fc.constantFrom(0, 0, 0, 1, 30, 400, 1_500),
})
const NAMES = ["a", "b", "c"]

const at = <T>(values: readonly T[], index: number): T => values[index % values.length]!

function perform(site: MirrorsSite, kinds: readonly TabKind[], input: MirrorsInput, step: Step) {
  const { act, which, detail } = step
  const { leader, live, shared, shown } = site
  const terminal = shared.length > 0 ? at(shared, which) : undefined
  if (act === Act.OPEN_TERMINAL) {
    const hasRoom = leader && shared.length < MOST_TERMINALS
    return hasRoom ? site.openTerminal(leader, input.terminal) : undefined
  }
  if (act === Act.OPEN_TAB)
    return live.length < MOST_TABS ? void site.open(at(kinds, which), true) : undefined
  if (isForTab(act)) return live.length > 0 ? onTab(site, at(live, which), act, detail) : undefined
  if (isForPane(act))
    return shown.length > 0 ? onPane(site, at(shown, which), act, detail) : undefined
  return terminal && onTerminal(site, terminal, act, detail)
}

const TAB_ACTS = [
  Act.HIDE,
  Act.SHOW,
  Act.SUSPEND,
  Act.STALL,
  Act.CLOSE_TAB,
  Act.RESUME_READERS,
  Act.DISCONNECT,
] as const
type TabAct = (typeof TAB_ACTS)[number]
const isForTab = (act: Act): act is TabAct => (TAB_ACTS as readonly Act[]).includes(act)

const PANE_ACTS = [Act.TYPE, Act.TYPE_AT_GRANT, Act.RESIZE, Act.PAUSE_READER, Act.DETACH] as const
type PaneAct = (typeof PANE_ACTS)[number]
const isForPane = (act: Act): act is PaneAct => (PANE_ACTS as readonly Act[]).includes(act)

type TerminalAct = Exclude<Act, TabAct | PaneAct | "open-terminal" | "open-tab">

function onTab(site: MirrorsSite, tab: Tab, act: TabAct, detail: number): void {
  switch (act) {
    case Act.HIDE:
      return tab.visible ? site.hide(tab) : undefined
    case Act.SHOW:
      return site.show(tab)
    case Act.SUSPEND:
      return tab.frozen ? undefined : site.suspend(tab)
    case Act.STALL:
      return site.stall(tab, detail % 2 === 0 ? 40 : 900)
    case Act.CLOSE_TAB:
      return site.close(tab)
    case Act.RESUME_READERS:
      return site.resumeReaders(tab, at(SLOW_MS, detail))
    case Act.DISCONNECT:
      return site.disconnect(tab)
  }
}

function onPane(
  site: MirrorsSite,
  pane: MirrorsSite["shown"][number],
  act: PaneAct,
  detail: number,
): void {
  switch (act) {
    case Act.TYPE:
      return site.type(pane, at(TYPED, detail))
    case Act.TYPE_AT_GRANT:
      site.type(pane, TYPED[0]!)
      return site.grant(pane.terminal, at(GRANTS, detail))
    case Act.RESIZE:
      return site.resize(pane, at(COLS, detail))
    case Act.PAUSE_READER:
      return site.pauseReader(pane)
    case Act.DETACH:
      return site.detach(pane)
  }
}

function onTerminal(
  site: MirrorsSite,
  terminal: MirrorsSite["shared"][number],
  act: TerminalAct,
  detail: number,
): void {
  switch (act) {
    case Act.EMIT:
      return site.emit(terminal, at(TOKENS, detail), detail % 5 !== 0)
    case Act.CLOSE_TERMINAL:
      return site.closeTerminal(terminal)
    case Act.ROOM:
      return site.giveRoom(terminal, at(ROOMS, detail))
    case Act.GRANT:
      return site.grant(terminal, at(GRANTS, detail))
    case Act.TYPE_LOCALLY:
      return site.typeLocally(terminal)
    case Act.RESIZE_LOCALLY:
      return site.resizeLocally(terminal, at(COLS, detail))
  }
}

/** Nothing goes wrong any more: every reader reads, and every terminal takes what is typed. */
async function calmDown(world: World, site: MirrorsSite, input: MirrorsInput): Promise<void> {
  world.note({ phase: "calm" })
  site.calmDown()
  for (const tab of site.live) {
    if (!tab.visible) site.show(tab)
    site.resumeReaders(tab, 0)
  }
  await settle(world, site)
  const { leader } = site
  if (leader && site.shared.length === 0) site.openTerminal(leader, input.terminal)
  for (const terminal of site.shared) {
    site.giveRoom(terminal, AMPLE)
    site.grant(terminal, [GrantMode.WRITE])
    site.emit(terminal, TOKENS[1]!, true)
  }
  await site.pause(START_MS)
  for (const tab of site.live) site.resumeReaders(tab, 0)
  for (const pane of site.shown) site.type(pane, TYPED[0]!)
  let problem = site.behind()
  for (let waited = 0; problem && waited < CATCH_UP_MS; waited += LOOK_MS) {
    await site.pause(LOOK_MS)
    problem = site.behind()
  }
  world.always(CATCHES_UP, !problem, problem ?? "", site.describePanes())
}

/** Terminals of a leading page, shared with the pages that follow it. */
export const mirrorsSuite: Suite<MirrorsInput> = {
  name: "mirrors",
  input: fc.record({
    engine: fc.constantFrom(Engine.CHROMIUM, Engine.FIREFOX, Engine.WEBKIT),
    parks: fc.array(fc.constantFrom(StorageParkPolicy.Never, StorageParkPolicy.Hidden), {
      minLength: 2,
      maxLength: 3,
    }),
    terminal: fc.record({
      window: fc.constantFrom(24, 60, 400),
      hasScreen: fc.boolean(),
      room: fc.constantFrom(AMPLE, 20),
    }),
    steps: fc.array(step, { minLength: 6, maxLength: 30 }),
  }),
  always: Object.values<string>(MirrorRule).concat(Object.values(SettleRule), CATCHES_UP),
  sometimes: Object.values(MirrorWitness),
  delays: [0, 1, 20].map((ms) => ms * TICKS_PER_MS),
  mutants: [
    {
      name: "input-under-a-former-grant",
      file: REGISTRY,
      find: "    const mirror = this.current(message)\n    if (!mirror) return",
      replace: `    const held = this.mirrors.get(message.term)
    const isInput = message.kind === ViewMessageKind.Input && held?.writable
    const mirror = isInput ? held : this.current(message)
    if (!mirror) return`,
      caughtBy: MirrorRule.INPUT,
    },
    {
      name: "keeps-what-was-not-granted",
      file: REGISTRY,
      find: "if (wanted.get(id) !== mirror.writable) this.remove(id)",
      replace: "if (!wanted.has(id)) this.remove(id)",
      caughtBy: MirrorRule.GRANTS,
    },
    {
      name: "resets-twice-for-a-stall",
      file: MIRROR,
      find: "    this.behind = false\n    this.reset()",
      replace: "    this.behind = false\n    this.reset()\n    this.reset()",
      caughtBy: MirrorRule.ONE_RESET,
    },
    {
      name: "loses-the-start-of-a-chunk",
      file: MIRROR,
      find: "term: this.id, bytes: chunk }",
      replace: "term: this.id, bytes: chunk.subarray(1) }",
      caughtBy: MirrorRule.SAME_OUTPUT,
    },
    {
      name: "stays-behind-for-good",
      file: MIRROR,
      find: "if (!this.behind || this.outstanding > 0) return",
      replace: "return",
      caughtBy: CATCHES_UP,
    },
    {
      name: "sends-twice-the-window",
      file: MIRROR,
      find: "if (this.outstanding + chunk.length > this.share.window) {",
      replace: "if (this.outstanding + chunk.length > this.share.window * 2) {",
      caughtBy: MirrorRule.WINDOW,
    },
    {
      name: "size-of-a-view-that-left",
      file: SHARE,
      find: "    this.policy.leave(mirror)\n",
      replace: "",
      caughtBy: MirrorRule.SIZE,
    },
  ],
  async prepare(mutant) {
    const page = await buildProgram<typeof mirrorProgram>(PAGE, mutant)
    const kernel = await buildProgram<typeof kernelProgram>(KERNEL)
    return {
      fingerprint: `${page.fingerprint}+${kernel.fingerprint}`,
      async run(world, input) {
        const site = new MirrorsSite(world, { page, kernel }, { engine: input.engine, led: false })
        const kinds = input.parks.map((park, index): TabKind => ({
          name: NAMES[index]!,
          park,
          revision: PRESENCE_REVISION,
        }))
        for (const kind of kinds) site.open(kind, true)
        await site.pause(START_MS)
        if (site.leader) site.openTerminal(site.leader, input.terminal)
        for (const each of input.steps) {
          await site.pause(each.waitMs)
          perform(site, kinds, input, each)
        }
        await calmDown(world, site, input)
        await leaveAll(world, site)
      },
    }
  },
}
