/**
 * The servers of programs, as `network()` shows them. Each question looks at the tables, so the answer is right however a
 * server has ended, and whoever has its listener now. The array stays the same one as long as nothing has changed.
 */
import type { PageOwner } from "../../../core/page-in-rust.ts"
import { Network, NETWORK_BASE } from "../../../tables/rows.ts"
import { ownersOf } from "../../../preview/owner.ts"
import { routeTo } from "../../../preview/route.ts"
import { type Listening, listeningIn } from "../../../sockets/listening.ts"
import type { Outside } from "../../../sockets/outside.ts"
import type {
  RuntimeNetworkListener,
  RuntimeNetworkListenerHandle,
  RuntimeNetworkListenerOwner,
  RuntimeNetworkListenerRoute,
} from "../../types/network.ts"
import { Listeners } from "../callbacks.ts"
import type { Notices } from "../notices.ts"

type Listed = readonly RuntimeNetworkListener[]
const NOBODY: Listed = Object.freeze([])
/** Whose listener is the page's own. Only the name server has one, and it is nothing to show. */
const PAGE = "manual"

export class ServerList {
  private last = NOBODY
  /** What those who listen have been told of. */
  private told = NOBODY
  private readonly callbacks = new Listeners<[]>()
  private listening = 0
  /** One for each listener, because its closed connections count together, whoever has asked for the way. */
  private readonly ways = new WeakMap<RuntimeNetworkListenerHandle, RuntimeNetworkListenerRoute>()
  private stopWatch = (): void => {}
  private isOver = false

  constructor(
    private readonly runtimeId: string,
    private readonly kernel: PageOwner,
    private readonly outside: Outside,
    private readonly notices: Notices,
  ) {}

  /** What there is now. */
  look(): Listed {
    if (this.isOver) return NOBODY
    const listeners = listeningIn(this.outside.sockets)
    const owners = ownersOf(this.kernel, listeners)
    const now = listeners.flatMap((one) => {
      const known = this.last.find(({ route }) => route.generation === one.number)
      // Its owner can end during the look, after a child has got it that the look had passed by then. The next look finds that.
      const owner = owners.get(one.number) ?? known?.owner
      return owner && owner.kind !== PAGE ? [this.listed(one, owner, known)] : []
    })
    const { last } = this
    const isSame = now.length === last.length && now.every((one, at) => one === last[at])
    return isSame ? last : (this.last = Object.freeze(now))
  }
  /** The entry from before, if it is still right. */
  private listed(
    { port, number: generation, family, address }: Listening,
    owner: RuntimeNetworkListenerOwner,
    known: RuntimeNetworkListener | undefined,
  ): RuntimeNetworkListener {
    if (known && isSameOwner(known.owner, owner)) return known
    const route = known?.route ?? Object.freeze({ runtimeId: this.runtimeId, port, generation })
    return Object.freeze({ route, owner, address, family })
  }

  /** `callback` hears of every change from now on, but not of what changed. Many changes at once may be one call. */
  subscribe(callback: () => void): () => void {
    if (this.listening++ === 0) this.begin()
    const leave = this.callbacks.add(callback)
    let isListening = true
    return () => {
      leave()
      if (isListening && --this.listening === 0) this.stopWatch()
      isListening = false
    }
  }
  private begin(): void {
    this.told = this.look()
    this.stopWatch = this.notices.watch(NETWORK_BASE + Network.Listeners, () => this.tell())
  }
  private tell(): void {
    const now = this.look()
    if (now === this.told) return
    this.told = now
    this.callbacks.tell()
  }

  /** The way to this listener and to no other. */
  resolve(handle: RuntimeNetworkListenerHandle): RuntimeNetworkListenerRoute | undefined {
    const { runtimeId, port, generation } = handle
    if (runtimeId !== this.runtimeId) return undefined
    const found = this.look().find(
      ({ route }) => route.generation === generation && route.port === port,
    )
    if (!found) return undefined
    const known = this.ways.get(found.route)
    if (known) return known
    const route = routeTo(this.outside, { port, number: generation, family: found.family })
    const way = Object.freeze({
      request: (...given) => !this.isOver && route.request(...given),
      connect: (...given) => (this.isOver ? null : route.connect(...given)),
    } satisfies RuntimeNetworkListenerRoute)
    this.ways.set(found.route, way)
    return way
  }

  /** There are no servers from now on, whatever programs still do. Those who listen hear of that. */
  end(): void {
    if (this.isOver) return
    this.isOver = true
    this.last = NOBODY
    this.stopWatch()
    queueMicrotask(() => this.tell())
  }
}

function isSameOwner(
  one: RuntimeNetworkListenerOwner,
  other: RuntimeNetworkListenerOwner,
): boolean {
  if (one.kind === PAGE || other.kind === PAGE) return one.kind === other.kind
  return one.pid === other.pid && one.job === other.job
}
