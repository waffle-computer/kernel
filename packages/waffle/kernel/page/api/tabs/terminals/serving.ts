/** The leader's side of its terminals in other tabs. Only a leader whose app grants terminals loads this file. */
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { reportLater } from "../../../own/callbacks.ts"
import type { Size } from "../../../own/terminals.ts"
import type { GrantFollower, ViewGrants } from "../../../types/tabs.ts"
import type { Channel, ViewLinks } from "../surroundings.ts"
import {
  type FromLeader,
  type FromViewer,
  type Granted,
  LeaderSays,
  ViewerSays,
} from "./messages.ts"
import { type Shared, sharedBehind, type Watcher } from "./shared.ts"

const Refusal = {
  NOT_SHARED: "A view can only be granted a shared terminal",
  TWICE: "A view can be granted a terminal only once",
} as const
type Say = (message: FromLeader) => void

/** One terminal in one other tab. */
class Copy implements Watcher {
  /** The tab has all output before this byte, and waits for more. */
  private at: number | undefined

  constructor(
    readonly number: number,
    readonly shared: Shared,
    readonly isWritable: boolean,
    private readonly say: Say,
    private readonly onOver: () => void,
  ) {
    shared.watch(this)
  }
  get granted(): Granted {
    const { number, isWritable, shared } = this
    return { copy: number, id: shared.id, title: shared.title, isWritable }
  }
  want(at: number): void {
    this.at = at
    this.more()
  }
  more(): void {
    const { at, number: copy } = this
    const { kept } = this.shared
    if (at === undefined || at === kept.end) return
    this.at = undefined
    const isFresh = !kept.has(at)
    const from = isFresh ? kept.start() : at
    this.say({ kind: LeaderSays.Output, copy, from, bytes: kept.since(from), isFresh })
  }
  typed(count: number): void {
    this.say({ kind: LeaderSays.Typed, copy: this.number, count })
  }
  /** Nobody can ask any more, so the tab gets all that is kept. One that waits for more has that already. */
  over(): void {
    const { kept } = this.shared
    const from = this.at ?? kept.first
    const [bytes, start] = [kept.since(from), kept.start()]
    this.say({ kind: LeaderSays.Ended, copy: this.number, from, start, bytes })
    this.onOver()
  }
  type(bytes: Uint8Array): void {
    if (this.isWritable) this.shared.type(this, bytes)
  }
  resize(size: Size): void {
    this.shared.resize(this, size)
  }
  leave(): void {
    this.shared.leave(this)
  }
}

/** One other tab. */
class Viewer {
  private readonly copies = new Map<number, Copy>()
  private count = 0
  private readonly channel: Channel<FromLeader>
  private readonly over = new AbortController()

  constructor(
    links: ViewLinks,
    id: string,
    private readonly onEnd: () => void,
    onLost: () => void,
  ) {
    this.channel = links.open(id, (data) => this.hear(data as FromViewer))
    const { signal } = this.over
    links.whenGone(id, signal).then(
      () => {
        if (signal.aborted) return
        this.end()
        onLost()
      },
      (error: unknown) => {
        if (!signal.aborted) reportLater(error)
      },
    )
  }
  private readonly say = (message: FromLeader): void => this.channel.post(message)
  /** What it may show from now on. One that it may show already goes on, unless it may type there now and couldn't, or the other way. */
  grant(all: ReadonlyMap<Shared, boolean>): void {
    const have = new Map<Shared, Copy>()
    for (const copy of Array.from(this.copies.values())) {
      if (all.get(copy.shared) === copy.isWritable) have.set(copy.shared, copy)
      else this.drop(copy)
    }
    const shown = Array.from(
      all,
      ([shared, isWritable]) => have.get(shared) ?? this.add(shared, isWritable),
    )
    this.say({ kind: LeaderSays.Terminals, terminals: shown.map(({ granted }) => granted) })
  }
  private add(shared: Shared, isWritable: boolean): Copy {
    const number = ++this.count
    const forget = (): void => void this.copies.delete(number)
    const copy = new Copy(number, shared, isWritable, this.say, forget)
    this.copies.set(number, copy)
    return copy
  }
  private drop(copy: Copy): void {
    this.copies.delete(copy.number)
    copy.leave()
  }
  /** What comes for a terminal that it had before is too late. */
  private hear(message: FromViewer): void {
    if (message.kind === ViewerSays.Gone) return this.end()
    const copy = this.copies.get(message.copy)
    if (!copy) return
    if (message.kind === ViewerSays.Want) copy.want(message.at)
    else if (message.kind === ViewerSays.Type) copy.type(message.bytes)
    else if (message.kind === ViewerSays.Size) copy.resize(message)
    else this.drop(copy)
  }
  end(): void {
    this.over.abort()
    for (const copy of Array.from(this.copies.values())) this.drop(copy)
    this.say({ kind: LeaderSays.Over })
    this.channel.close()
    this.onEnd()
  }
}

/** All other tabs, as long as this one leads. */
export class Serving {
  private readonly viewers = new Map<string, Viewer>()

  /** `onLost`: the browser says that a tab is gone. If it is wrong, that tab asks again when it hears of this one. */
  constructor(
    private readonly links: ViewLinks,
    private grants: GrantFollower,
    private readonly onLost: () => void,
  ) {}
  /** The app grants something else from now on. */
  change(grants: GrantFollower): void {
    this.grants = grants
    for (const [id, viewer] of Array.from(this.viewers)) viewer.grant(this.grantedTo(id))
  }
  /** A tab asks for what it may show. It asks again when it got no answer. */
  show(id: string): void {
    const viewer = this.viewers.get(id) ?? this.add(id)
    viewer.grant(this.grantedTo(id))
  }
  private add(id: string): Viewer {
    const forget = (): void => void this.viewers.delete(id)
    const viewer = new Viewer(this.links, id, forget, this.onLost)
    this.viewers.set(id, viewer)
    return viewer
  }
  end(): void {
    for (const viewer of Array.from(this.viewers.values())) viewer.end()
  }
  /** An app that grants what can't be shown has a mistake. Its page hears of it, and the other tab shows nothing. */
  private grantedTo(id: string): ReadonlyMap<Shared, boolean> {
    try {
      return sharedIn(this.grants({ id }))
    } catch (error) {
      reportLater(error)
      return new Map()
    }
  }
}

/** Each terminal, and whether it can be typed into. */
function sharedIn({ terminals = [] }: ViewGrants): Map<Shared, boolean> {
  const all = new Map<Shared, boolean>()
  for (const { terminal, writable } of terminals) {
    const shared = sharedBehind(terminal)
    if (!shared) throw new VfsErrnoError(Errno.EINVAL, Refusal.NOT_SHARED)
    if (all.has(shared)) throw new VfsErrnoError(Errno.EINVAL, `${Refusal.TWICE}: ${shared.id}`)
    all.set(shared, Boolean(writable))
  }
  for (const shared of Array.from(all.keys())) if (shared.isOver) all.delete(shared)
  return all
}
