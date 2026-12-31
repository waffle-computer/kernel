/** What a tab does for the suite `page-tabs`, which stands outside of it: it shares a workspace as an app would. */
import { type PageView, pageView, Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import { joinWorkspace } from "../../../../../kernel/page/api/tabs.ts"
import { channelName, REVISION, Say } from "../../../../../kernel/page/api/tabs/messages.ts"
import { Presence } from "../../../../../kernel/page/api/tabs/presence.ts"
import { surroundingsOf } from "../../../../../kernel/page/api/tabs/surroundings.ts"
import type {
  JoinWorkspaceOptions,
  JsonValue,
  WorkspacePresence,
} from "../../../../../kernel/page/types/tabs.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { VolumeLine } from "../../../../../store/disk/disk-watch.ts"
import { codeOf, sh } from "../life/in-page.ts"
import { notesOf } from "../life/losing.ts"
import {
  hangingDisk,
  inVolume,
  leftBy,
  MARK,
  restingDisk,
  until,
  whenDiskHangs,
} from "../life/tools.ts"
import { aloneIn } from "./alone.ts"
import { FORMAT } from "./terminals/screen.ts"
import { terminalsIn } from "./terminals/in-page.ts"

/** This page, and somebody who looks away from it when a test says so. No script can really hide a page. */
class Look implements PageView {
  private isAway = false
  private readonly page = pageView()!
  private readonly listeners = new Set<(sight: Sight) => void>()
  readonly locks = navigator.locks

  constructor(
    private readonly isPhone: boolean,
    readonly lastSaveMs?: number,
  ) {}
  isHidden = (): boolean => this.isAway || this.page.isHidden()
  isStoppedWhenHidden = (): boolean => this.isPhone
  listen(listener: (sight: Sight) => void): () => void {
    const stop = this.page.listen(listener)
    this.listeners.add(listener)
    return () => {
      stop()
      this.listeners.delete(listener)
    }
  }
  see(sight: typeof Sight.Hidden | typeof Sight.Visible): void {
    this.isAway = sight === Sight.Hidden
    for (const listener of Array.from(this.listeners)) listener(sight)
  }
}

export interface Seen {
  /** Its role, and what it waits for. */
  readonly now: string
  /** The code or the message of why it has ended. */
  readonly error: string | undefined
  readonly starts: number
  /** All it has been told since it joined. */
  readonly story: readonly string[]
  /** The names of the errors that no call could answer with. */
  readonly heard: readonly string[]
  readonly published: JsonValue | undefined
}
const wordOf = ({ role, wait }: WorkspacePresence["state"]): string =>
  wait ? `${role} ${wait}` : role

/** A browser may take long to say that a site's storage is broken. */
const START_MS = 45_000

let look: Look | undefined
let lastSaveMs: number | undefined
let disk: (() => Worker) | undefined
let presence: WorkspacePresence | undefined
let runtime: Runtime | undefined
let starts = 0
let story: string[] = []
let heard: string[] = []

const startIn =
  (volume: string, view: PageView | undefined): JoinWorkspaceOptions["start"] =>
  async ({ signal, onStartupStage }) => {
    starts++
    runtime = undefined
    const options = inVolume(volume, {
      workspaceOwnership: { onBusy: "wait", signal },
      onStartupStage,
      workers: { disk },
      onError: (error) => {
        console.error(error)
        heard.push((error as Error).name)
      },
    })
    const made = view ? createRuntime(options, undefined, view) : createRuntime(options)
    // An app may do so as soon as it hears of a loss. This tab has to follow the next leader all the same, or say that it can't.
    made.filesystem.onStateChange = ({ status }) => {
      if (status === "failed") void made.dispose().catch(() => {})
    }
    try {
      await made.filesystem.ready()
    } catch (error) {
      await made.dispose()
      throw error
    }
    return (runtime = made)
  }
/** A tab leads as soon as it has the volume, and its runtime comes a moment later. */
async function live(): Promise<Runtime> {
  await until(() => runtime !== undefined, START_MS)
  if (!runtime) throw new Error(`this tab has no runtime: ${JSON.stringify(inPage.seen())}`)
  return runtime
}
const joined = (): WorkspacePresence => {
  if (!presence) throw new Error("this tab has not joined")
  return presence
}
/** What tabs tell each other with cookies, because a page can set one and look for one without a pause. */
const Sign = { Still: "still", Awake: "awake" } as const
type Sign = (typeof Sign)[keyof typeof Sign]
const cookieOf = (sign: Sign, volume: string): string => `${sign}-${volume}=1`
const give = (sign: Sign, volume: string): void => void (document.cookie = cookieOf(sign, volume))
const sees = (sign: Sign, volume: string): boolean =>
  document.cookie.split("; ").includes(cookieOf(sign, volume))
/**
 * The page hears nothing and runs no timer until another tab wakes it. A tab that `seesStill` can be sure that this one answers no
 * more. Tells whether it was woken within `limitMs`.
 */
function standStill(volume: string, limitMs: number): boolean {
  give(Sign.Still, volume)
  for (const end = performance.now() + limitMs; performance.now() < end;)
    if (sees(Sign.Awake, volume)) return true
  return false
}

const inPage = {
  ...terminalsIn(joined, live),
  ...aloneIn((made) => void (runtime = made)),
  /** Before it joins: when it leads, its disk Worker rests for so long after each write. */
  savesSlowly(restMs: number): void {
    disk = () => restingDisk(restMs)
  },
  /** The same, and when it is left it waits up to `limitMs` for its last save. */
  leavesSlowly(restMs: number, limitMs: number): void {
    disk = () => restingDisk(restMs)
    lastSaveMs = limitMs
  },
  /** Beside its own wait, this tab waits once more for the leader, and asks after each `ms` whether that one was stopped. */
  async keepsAsking(volume: string, ms: number): Promise<void> {
    const { life } = (await inPage.whoLeads(volume)) as { readonly life: string }
    void new VolumeLine(volume, navigator.locks, ms).whenLeft(life, new AbortController().signal)
  },
  /**
   * Before it joins: when it leads, its disk Worker never comes back from what `changeAndHang` has it write. When it is left, it waits up to
   * `limitMs` for that, or as long as any page does.
   */
  hangsLater(limitMs?: number): void {
    disk = () => hangingDisk()
    lastSaveMs = limitMs
  },
  /** Saves one file, and is in the middle of saving another one when this is over. */
  async changeAndHang(): Promise<void> {
    const running = await live()
    await sh(running, "echo saved >/work/first; sync")
    const hangs = whenDiskHangs()
    void sh(running, `echo ${MARK} >/work/second; sync`).catch(() => {})
    await hangs
  },
  /** `isPhone`: the test can hide it, and it then gives its volume to others. */
  join(volume: string, isPhone: boolean): void {
    look = isPhone || lastSaveMs !== undefined ? new Look(isPhone, lastSaveMs) : undefined
    const start = startIn(volume, look)
    presence = look
      ? new Presence({ start, terminalFormat: FORMAT }, { ...surroundingsOf(volume), view: look })
      : joinWorkspace(volume, { start, terminalFormat: FORMAT })
    starts = 0
    story = []
    heard = []
    presence.onChange = (state) => void story.push(wordOf(state))
  },
  seen(): Seen {
    const { state, view } = joined()
    const { error } = state as { readonly error?: Error & { readonly code?: string } }
    return {
      now: wordOf(state),
      error: error && (error.code ?? error.message),
      starts,
      story,
      heard,
      published: view?.state,
    }
  },
  sh: async (script: string): Promise<string> => sh(await live(), script),
  /** Goes on for as long as it can. */
  async begin(script: string): Promise<void> {
    const running = await live()
    void sh(running, script).catch(() => {})
  },
  /** What the leader answers when a tab asks. */
  whoLeads(volume: string): Promise<JsonValue> {
    const { promise, resolve } = Promise.withResolvers<JsonValue>()
    const channel = new BroadcastChannel(channelName(volume))
    channel.onmessage = ({ data }) => {
      if (data.kind === Say.Here) resolve(data)
    }
    channel.postMessage({ kind: Say.Probe, rev: REVISION })
    return promise.finally(() => channel.close())
  },
  /** Says this to every tab of the volume, also to this one, and waits until this one has heard it. */
  async tellAll(volume: string, message: JsonValue): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    const mouth = new BroadcastChannel(channelName(volume))
    const ear = new BroadcastChannel(channelName(volume))
    // Those who listened before hear it first.
    ear.onmessage = () => resolve()
    mouth.postMessage(message)
    await promise
    mouth.close()
    ear.close()
  },
  /** What tabs of this volume have noted about changes that were not saved. */
  notes: (volume: string): string[] => notesOf(volume),
  /** Joins as soon as another tab has noted something, and after `limitMs` in any case. Tells whether one has. */
  async joinOnceNoted(volume: string, limitMs: number): Promise<boolean> {
    const isNoted = await until(() => notesOf(volume).length > 0, limitMs)
    inPage.join(volume, false)
    return isNoted
  },
  publish: (state: JsonValue): void => joined().lease!.publish(state),
  leave: (): Promise<string | undefined> => codeOf(joined().leave()),
  hide: (): void => look!.see(Sight.Hidden),
  /** Hides this tab too. Tells what its app hears meanwhile, and how many notes there are each time. */
  hideAndHear(volume: string): [string, number][] {
    const tab = joined()
    const { onChange } = tab
    const all: [string, number][] = []
    tab.onChange = (state) => void all.push([wordOf(state), notesOf(volume).length])
    look!.see(Sight.Hidden)
    tab.onChange = onChange
    return all
  },
  show: (): void => look!.see(Sight.Visible),
  standStill,
  hideAndStandStill(volume: string, limitMs: number): boolean {
    look!.see(Sight.Hidden)
    return standStill(volume, limitMs)
  },
  /** Its first look at who leads is under way when the page has no more time. */
  async joinAndStandStill(volume: string, limitMs: number): Promise<boolean> {
    // Chromium sends the first request of a page only when that has time. A page that joins anew has asked before.
    await navigator.locks.query()
    inPage.join(volume, false)
    return standStill(volume, limitMs)
  },
  /** Another tab of this volume stands still. */
  seesStill: (volume: string): boolean => sees(Sign.Still, volume),
  wake: (volume: string): void => give(Sign.Awake, volume),
  /** Waits until its runtime is there or it has ended. */
  async settled(): Promise<Seen> {
    await until(() => runtime !== undefined || joined().state.role === "ended", START_MS)
    return inPage.seen()
  },
  /** Whoever has the locks of the whole site, or waits for one. */
  async locks(): Promise<string[]> {
    const { held = [], pending = [] } = await navigator.locks.query()
    return held.concat(pending).map(({ name }) => String(name))
  },
  /** Joins, leads, leaves, and says what is still there. */
  leftAfter: (volume: string): Promise<Record<string, unknown>> =>
    leftBy(async () => {
      inPage.join(volume, false)
      await until(() => joined().state.role === "leader")
      await sh(await live(), "echo kept >/work/file")
      await joined().leave()
    }),
  /** The page has had a runtime already when it joins, and ends that one later. Tells what the tab said before that. */
  async joinBeside(volume: string): Promise<string[]> {
    const other = createRuntime()
    await other.filesystem.ready()
    inPage.join(volume, false)
    await until(() => joined().state.wait !== undefined)
    const before = [wordOf(joined().state), String(starts)]
    await other.dispose()
    return before
  },
}
export type SharedTab = typeof inPage
Object.assign(globalThis, { shared: inPage })
