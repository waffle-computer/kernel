/** The leader's side of its terminals in other tabs. Only a leader whose app grants terminals loads this file. */
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { reportLater } from "../../../own/callbacks.ts"
import { Copy } from "./copy.ts"
import type { GrantFollower, ViewGrants } from "../../../types/tabs.ts"
import type { Channel, ViewLinks } from "../surroundings.ts"
import {
  type FromLeader,
  type FromViewer,
  type Granted,
  LeaderSays,
  ViewerSays,
} from "./messages.ts"
import { type Shared, sharedBehind } from "./shared.ts"

const Refusal = {
  NOT_SHARED: "A view can only be granted a shared terminal",
  TWICE: "A view can be granted a terminal only once",
} as const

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
    if (this.over.signal.aborted) return
    const terminals: Granted[] = []
    for (const [shared, isWritable] of all) {
      const existing = have.get(shared)
      // Only an existing copy can still be draining the final answer.
      if (!existing && shared.isOver) continue
      terminals.push((existing ?? this.add(shared, isWritable)).granted)
    }
    this.say({ kind: LeaderSays.Terminals, terminals })
  }
  private add(shared: Shared, isWritable: boolean): Copy {
    const number = ++this.count
    const copy = new Copy(number, shared, isWritable, this.say, this.drop)
    this.copies.set(number, copy)
    return copy
  }
  private readonly drop = (copy: Copy): void => {
    this.copies.delete(copy.number)
    copy.leave()
  }
  /** What comes for a terminal that it had before is too late. */
  private hear(message: FromViewer): void {
    const copy = this.copies.get(message.copy)
    if (!copy) return
    if (message.kind === ViewerSays.Want) copy.want(message)
    else if (message.kind === ViewerSays.Type) copy.type(message.bytes)
    else if (message.kind === ViewerSays.Size) copy.resize(message)
    else {
      if (copy.shared.isOver) this.say({ kind: LeaderSays.Finished, copy: copy.number })
      this.drop(copy)
    }
  }
  end(): void {
    this.onEnd()
    this.over.abort()
    for (const copy of Array.from(this.copies.values())) this.drop(copy)
    this.say({ kind: LeaderSays.Over })
    this.channel.close()
  }
}

/** All other tabs, as long as this one leads. */
export class Serving {
  private readonly viewers = new Map<string, Viewer>()
  private readonly changes: (() => void)[] = []

  /** `onLost`: the browser says that a tab is gone. If it is wrong, that tab asks again when it hears of this one. */
  constructor(
    private readonly links: ViewLinks,
    private grants: GrantFollower,
    private readonly onLost: () => void,
  ) {}
  /** The app grants something else from now on. */
  change(grants: GrantFollower): void {
    this.apply(() => {
      this.grants = grants
      for (const [id, viewer] of this.viewers) viewer.grant(this.grantedTo(id))
    })
  }
  /** A tab asks for what it may show. */
  show(id: string): void {
    const forget = (): void => void this.viewers.delete(id)
    const viewer = new Viewer(this.links, id, forget, this.onLost)
    this.viewers.set(id, viewer)
    this.apply(() => viewer.grant(this.grantedTo(id)))
  }
  /** Finish a change for every view before applying changes requested by callbacks. */
  private apply(change: () => void): void {
    this.changes.push(change)
    if (this.changes.length > 1) return
    try {
      for (const next of this.changes) next()
    } finally {
      this.changes.length = 0
    }
  }
  end(): void {
    const viewers = Array.from(this.viewers.values())
    this.viewers.clear()
    this.changes.length = 0
    for (const viewer of viewers) viewer.end()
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
  return all
}
