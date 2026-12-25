/**
 * The page's half of the programs' graphics card: which program may use it, and the shared memory of each connection. Commands and
 * replies go through that memory between the program's Worker and the display's, and never through the page.
 */
import { gpuPayloadLayout } from "../../../../browser/display/generated/graphics-layout.ts"
import { isRevoked } from "../../../../browser/display/eligibility.ts"
import type {
  createDisplayOwner,
  GraphicsGrant,
  GraphicsSession,
} from "../../../../browser/display/owner.ts"
import {
  OPEN_CONTROL_BYTES,
  READER_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
} from "../../../../browser/display/protocol.ts"
import { bytes } from "../../../../memory/platform.ts"
import type { RuntimeReservations } from "../../../../memory/reservations.ts"
import { EBADF, EMFILE, ENODEV, ENOMEM, EPIPE } from "../../../abi/wire.ts"
import { P, PROC_BASE, ProcState } from "../../../core.ts"
import {
  type Answer,
  Ask,
  type CloseNews,
  type Desk,
  type FindQuestion,
  type Link,
  type News,
  type OpenQuestion,
  type Question,
  Tell,
} from "../../../graphics/messages.ts"
import type { Program } from "../../own/process.ts"
import type { Started } from "../page.ts"

const LABEL = "control"
const COMMAND_RING_BYTES = 4 * 1024 * 1024 + RECORD_RING_HEADER_BYTES
const REPLY_RING_BYTES = 256 * 1024 + RECORD_RING_HEADER_BYTES
const NO_CONNECTION = 0

/** The memory of a connection. It is freed when neither the display's Worker nor the program uses it any more. */
interface Held {
  readonly link: Link
  /** Whose threads have used it. */
  readonly workers: Set<number>
  /** The display's Worker is through with it. The program may still read the last replies. */
  isOver: boolean
}
/** A process that has opened a connection, until it ends or goes on with another program. */
interface Image {
  readonly pid: number
  readonly slot: number
  readonly generation: number
  readonly links: Map<number, Held>
  /** The number of the one that the program has, or `NO_CONNECTION`. It has one at a time. */
  current: number
  lastId: number
  grant: GraphicsGrant | undefined
  /** Ends the watch over its row. */
  readonly unwatch: () => void
}
type DisplayOwner = ReturnType<typeof createDisplayOwner>

export class GraphicsDesk implements Desk {
  /** By the number of the program that the page has started. All that it starts in turn may use the card too. */
  private readonly sessions = new Map<number, GraphicsSession>()
  private readonly images = new Map<number, Image>()
  private generations = 0

  constructor(
    private readonly owner: DisplayOwner,
    private readonly ledger: RuntimeReservations,
    private readonly machine: Pick<Started, "kernel" | "notices" | "dropGraphics">,
  ) {}

  /** `program` has just been started. The page hears nothing of it before this, because its messages come later. */
  allow(session: GraphicsSession, { pid, left }: Program): void {
    this.sessions.set(pid, session)
    const forget = (): void => void this.sessions.delete(pid)
    left.then(forget, forget)
  }

  answer(question: Question): Answer {
    return question.kind === Ask.Open ? this.open(question) : this.find(question)
  }
  hear(news: News): void {
    const { kind, pid } = news
    if (kind === Tell.Close) return this.close(news)
    if (kind === Tell.Replaced) return this.forget(pid)
    this.look(pid)
  }

  /** The runtime has ended its programs, and the display goes next. */
  end(): void {
    for (const pid of this.images.keys()) this.forget(pid)
  }

  private open(question: OpenQuestion): Answer {
    const { pid, slot, app, worker } = question
    if (!this.isThere(question)) return -EPIPE
    const session = this.sessions.get(app)
    if (!session) return -ENODEV
    if (isRevoked(session)) return -EPIPE
    const image = this.images.get(pid) ?? this.meet(pid, slot)
    if (image.links.get(image.current)?.isOver === false) return -EMFILE
    this.leave(image)
    try {
      image.grant ??= this.grantFor(image, pid, session)
    } catch {
      // The runtime ends.
      return -EPIPE
    }
    const link = this.linkFor(image.lastId + 1)
    if (!link) return -ENOMEM
    image.lastId = link.id
    image.current = link.id
    image.links.set(link.id, { link, workers: new Set([worker]), isOver: false })
    image.grant.open(link)
    return link
  }
  /**
   * The browser doesn't promise the order in which messages of several Workers come. So the thread that asks may have left with its
   * program, and nobody would ever close this connection.
   */
  private isThere({ by, thread, worker }: OpenQuestion): boolean {
    const { words } = this.machine.kernel
    const row = rowOf(by)
    const isIn = (field: P, wanted: number): boolean => Atomics.load(words, row + field) === wanted
    return isIn(P.State, ProcState.Running) && isIn(P.Pid, thread) && isIn(P.Worker, worker)
  }
  private find({ pid, id, worker }: FindQuestion): Answer {
    const image = this.images.get(pid)
    if (!image || id === NO_CONNECTION || id > image.lastId) return -EBADF
    const held = image.links.get(id)
    if (!held || image.current !== id) return -EPIPE
    held.workers.add(worker)
    return held.link
  }
  /** `worker` has dropped it already. */
  private close({ pid, id, worker }: CloseNews): void {
    const image = this.images.get(pid)
    if (image?.current !== id) return
    image.links.get(id)?.workers.delete(worker)
    image.grant?.close(id)
    this.leave(image)
  }
  /** The program has its connection no more. */
  private leave(image: Image): void {
    const id = image.current
    image.current = NO_CONNECTION
    if (image.links.get(id)?.isOver) this.free(image, id)
  }
  /** Also in the Workers whose threads have used it. */
  private free({ links, pid }: Image, id: number): void {
    const held = links.get(id)
    if (!held) return
    links.delete(id)
    const { control, commands, replies, arena, reader } = held.link
    this.release([control, commands, replies, arena, reader])
    for (const worker of held.workers) this.machine.dropGraphics(worker, { pid, id })
  }
  private forget(pid: number): void {
    const image = this.images.get(pid)
    if (!image) return
    this.images.delete(pid)
    image.unwatch()
    this.leave(image)
    image.grant?.dispose()
  }

  /** The tables are watched too: a Worker that has crashed doesn't tell of its programs. */
  private meet(pid: number, slot: number): Image {
    const image: Image = {
      pid,
      slot,
      generation: ++this.generations,
      links: new Map(),
      current: NO_CONNECTION,
      lastId: NO_CONNECTION,
      grant: undefined,
      unwatch: this.machine.notices.watch(rowOf(slot) + P.State, () => this.look(pid)),
    }
    this.images.set(pid, image)
    return image
  }
  private look(pid: number): void {
    const image = this.images.get(pid)
    if (!image) return
    const { words } = this.machine.kernel
    const row = rowOf(image.slot)
    const state = Atomics.load(words, row + P.State)
    const isOver = state === ProcState.Free || state === ProcState.Zombie
    if (isOver || Atomics.load(words, row + P.Pid) !== pid) this.forget(pid)
  }

  private grantFor(image: Image, pid: number, session: GraphicsSession): GraphicsGrant {
    const { generation, links } = image
    const grant = this.owner.grantIn(session, { pid, generation }, ({ id }) => {
      const held = links.get(id)
      if (!held) return
      held.isOver = true
      if (image.current !== id) this.free(image, id)
    })
    // It ends by itself with the display's Worker. The next connection gets a new one then.
    void grant.retired().then(() => {
      if (image.grant === grant) image.grant = undefined
    })
    return grant
  }
  /** Nothing when the page may not have so much memory. */
  private linkFor(id: number): Link | undefined {
    const made: SharedArrayBuffer[] = []
    const make = (length: number): SharedArrayBuffer => {
      const buffer = this.ledger.buffer(LABEL, { kind: "fixed-buffer", length: bytes(length) })
      made.push(buffer)
      return buffer
    }
    try {
      return {
        id,
        control: make(OPEN_CONTROL_BYTES),
        commands: make(COMMAND_RING_BYTES),
        replies: make(REPLY_RING_BYTES),
        arena: make(gpuPayloadLayout.byteLength),
        reader: make(READER_CONTROL_BYTES),
      }
    } catch {
      this.release(made)
      return undefined
    }
  }
  private release(buffers: readonly SharedArrayBuffer[]): void {
    for (const buffer of buffers) this.ledger.release(LABEL, buffer)
  }
}

const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS
