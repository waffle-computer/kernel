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

/** A process that has opened a connection, until it ends or goes on with another program. */
interface Image {
  readonly slot: number
  readonly generation: number
  /** All that the display's Worker may still use. */
  readonly links: Map<number, Link>
  /** The number of the open one, or `NO_CONNECTION`. A process has one at a time. */
  current: number
  lastId: number
  grant: GraphicsGrant | undefined
  /** Ends the watch over its row. */
  readonly leave: () => void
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
    private readonly machine: Pick<Started, "kernel" | "notices">,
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
    if (kind === Tell.Close) return this.close(pid, news.id)
    if (kind === Tell.Replaced) return this.forget(pid)
    this.look(pid)
  }

  private open({ pid, slot, app }: OpenQuestion): Answer {
    const session = this.sessions.get(app)
    if (!session) return -ENODEV
    if (isRevoked(session)) return -EPIPE
    const image = this.images.get(pid) ?? this.meet(pid, slot)
    if (image.current !== NO_CONNECTION) return -EMFILE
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
    image.links.set(link.id, link)
    image.grant.open(link)
    return link
  }
  private find({ pid, id }: FindQuestion): Answer {
    const image = this.images.get(pid)
    if (!image || id === NO_CONNECTION || id > image.lastId) return -EBADF
    const link = image.links.get(id)
    return link && image.current === id ? link : -EPIPE
  }
  private close(pid: number, id: number): void {
    const image = this.images.get(pid)
    if (image?.current !== id) return
    image.current = NO_CONNECTION
    image.grant?.close(id)
  }
  private forget(pid: number): void {
    const image = this.images.get(pid)
    if (!image) return
    this.images.delete(pid)
    image.leave()
    image.grant?.dispose()
  }

  /** The tables are watched too: a Worker that has crashed doesn't tell of its programs. */
  private meet(pid: number, slot: number): Image {
    const image: Image = {
      slot,
      generation: ++this.generations,
      links: new Map(),
      current: NO_CONNECTION,
      lastId: NO_CONNECTION,
      grant: undefined,
      leave: this.machine.notices.watch(rowOf(slot) + P.State, () => this.look(pid)),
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
      const link = links.get(id)
      if (!link) return
      links.delete(id)
      if (image.current === id) image.current = NO_CONNECTION
      this.release([link.control, link.commands, link.replies, link.arena, link.reader])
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
