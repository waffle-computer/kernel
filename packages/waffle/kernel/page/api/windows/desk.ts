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
import { NONE, P, PROC_BASE, ProcState } from "../../../tables/layout.ts"
import { App, APP_BASE } from "../../../tables/rows.ts"
import {
  type Answer,
  Ask,
  type CloseNews,
  type Desk,
  type FindQuestion,
  type Image,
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
/** The `image` of a child of `fork` that has begun no program yet. */
const NO_PROGRAM = 0

/** The memory of a connection. It is freed when neither the display's Worker nor the program uses it any more. */
interface Held {
  readonly link: Link
  /** Whose threads have used it. */
  readonly workers: Set<number>
  /** The display's Worker is through with it. The program may still read the last replies. */
  isOver: boolean
}
interface Row extends Image {
  readonly slot: number
  readonly began: number
}
/** A process that has opened a connection, until it ends or goes on with another program. */
interface User extends Row {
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
  private readonly images = new Map<number, User>()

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

  /**
   * Whether the program that has made a connection still runs and may use the card, also when it has not opened it. The kernel
   * remembers of a `connect` only which program it was. So one that has ended or gone on with another program meanwhile may not.
   */
  isEligible(peer: Image): boolean {
    if (peer.image === NO_PROGRAM) return false
    const slot = this.machine.kernel.find(peer.pid)
    if (slot === NONE) return false
    const session = this.sessionIn(slot)
    if (!session || isRevoked(session)) return false
    // Behind all that was read of the row, because it may be another process's by now.
    return this.runsProgram({ ...peer, slot })
  }
  /** The session of the app that a process belongs to. It never moves to another app. No read here may come after a later one. */
  private sessionIn(slot: number): GraphicsSession | undefined {
    const { words } = this.machine.kernel
    const app = Atomics.load(words, PROC_BASE + slot * P.WORDS + P.App) - 1
    if (app === NONE) return undefined
    return this.sessions.get(Atomics.load(words, APP_BASE + app * App.WORDS + App.First))
  }

  answer(question: Question): Answer {
    return question.kind === Ask.Open ? this.open(question) : this.find(question)
  }
  hear(news: News): void {
    const { kind, pid } = news
    if (kind === Tell.Close) return this.close(news)
    this.look(pid)
  }

  /** The runtime has ended its programs, and the display goes next. */
  end(): void {
    for (const pid of this.images.keys()) this.forget(pid)
  }

  private open(question: OpenQuestion): Answer {
    const { app, worker } = question
    if (!this.runs(question)) return -EPIPE
    const session = this.sessions.get(app)
    if (!session) return -ENODEV
    if (isRevoked(session)) return -EPIPE
    const image = this.userOf(question)
    if (image.links.get(image.current)?.isOver === false) return -EMFILE
    this.leave(image)
    try {
      image.grant ??= this.grantFor(image, session)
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
   * Whether the process still runs this program. The tables say so, because the browser doesn't promise the order in which messages
   * of several Workers come: a question may come after the end of the program that asks, and nobody would ever close the connection.
   *
   * The page has no lock here, so the number of the process comes last. Nobody else gets it meanwhile. When it is still there, all
   * that was read before is of this process too, and not of the next one in the row.
   */
  private runsProgram({ slot, pid, image }: Omit<Row, "began">): boolean {
    const { words } = this.machine.kernel
    const read = (field: P): number => Atomics.load(words, PROC_BASE + slot * P.WORDS + field)
    if (read(P.Executed) !== image) return false
    const state = read(P.State)
    return state !== ProcState.Free && state !== ProcState.Zombie && read(P.Pid) === pid
  }
  /** The same for a message, which can come so late that an ended process's number and row belong to another one. */
  private runs(row: Row): boolean {
    return this.machine.kernel.commands.beganAt(row.slot) === row.began && this.runsProgram(row)
  }
  /** Without what the last program of the same process had, or an ended process with this number. */
  private userOf(row: Row): User {
    this.look(row.pid)
    return this.images.get(row.pid) ?? this.meet(row)
  }
  private find({ pid, image: program, id, worker }: FindQuestion): Answer {
    this.look(pid)
    const image = this.images.get(pid)
    if (image?.image !== program || id === NO_CONNECTION || id > image.lastId) return -EBADF
    const held = image.links.get(id)
    if (!held || image.current !== id) return -EPIPE
    held.workers.add(worker)
    return held.link
  }
  /** `worker` has dropped it already. */
  private close({ pid, image: program, began, id, worker }: CloseNews): void {
    const image = this.images.get(pid)
    if (image?.image !== program || image.began !== began || image.current !== id) return
    image.links.get(id)?.workers.delete(worker)
    image.grant?.close(id)
    this.leave(image)
  }
  /** The program has its connection no more. */
  private leave(image: User): void {
    const id = image.current
    image.current = NO_CONNECTION
    if (image.links.get(id)?.isOver) this.free(image, id)
  }
  /** Also in the Workers whose threads have used it. */
  private free({ links, pid, image }: User, id: number): void {
    const held = links.get(id)
    if (!held) return
    links.delete(id)
    const { control, commands, replies, arena, reader } = held.link
    this.release([control, commands, replies, arena, reader])
    for (const worker of held.workers) this.machine.dropGraphics(worker, { pid, image, id })
  }
  private forget(pid: number): void {
    const image = this.images.get(pid)
    if (!image) return
    this.images.delete(pid)
    image.unwatch()
    this.leave(image)
    image.grant?.dispose()
  }

  /** The tables are watched too: nobody tells of a program that has made room for another one, and no Worker that has crashed does. */
  private meet({ pid, image: program, slot, began }: Row): User {
    const image: User = {
      pid,
      image: program,
      slot,
      began,
      links: new Map(),
      current: NO_CONNECTION,
      lastId: NO_CONNECTION,
      grant: undefined,
      unwatch: this.machine.notices.watch(PROC_BASE + slot * P.WORDS + P.State, () =>
        this.look(pid),
      ),
    }
    this.images.set(pid, image)
    return image
  }
  private look(pid: number): void {
    const image = this.images.get(pid)
    if (image && !this.runs(image)) this.forget(pid)
  }

  private grantFor(image: User, session: GraphicsSession): GraphicsGrant {
    const { pid, image: generation, links } = image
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
