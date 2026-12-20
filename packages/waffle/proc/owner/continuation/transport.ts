import { RestoreStep, PublicationProbe } from "../message-types.js"
import { describeFailures } from "../../../core/control/error-causes.js"
import { SUCCESS, ENOMEM, EAGAIN } from "../../../core/control/errno.js"
import {
  directoryState,
  findDirectoryProcess,
  settleDirectoryJobLifetimes,
} from "../../directory.js"
import { claimOutcome } from "../../outcome.js"
import { ProcessError, ProcessExitKind, Signal } from "../../types.js"
import type { ContinuationPage, Reservation, RestoreImage } from "./attempt.js"
import type {
  MainRegistration,
  RestoreControlMessage,
  RestorePageMessage,
  RestoreRegistration,
} from "../service-messages.js"
import type { OwnerImage } from "../spawn.js"

type Send = (message: RestorePageMessage) => void
type Ticket = ReturnType<ContinuationPage["begin"]>
interface Pending {
  readonly attempt: Reservation
  readonly admitted: ReturnType<typeof Promise.withResolvers<void>>
  copied?: ReturnType<typeof Promise.withResolvers<void>>
  readonly prepared: ReturnType<typeof Promise.withResolvers<RestoreImage>>
  readonly released: ReturnType<typeof Promise.withResolvers<void>>
  readonly fail: (error: unknown) => void
  readonly ticket: Ticket
  control?: Int32Array
  parent?: OwnerImage
  ready?: () => void
  expire?: () => void
  cancelling?: boolean
  observed?: ProcessError
}

/** The owner posts on one FIFO. Returning a permit and accepting a restore are separate turns. */
export class RestoreTransport implements ContinuationPage {
  private readonly pending = new Map<number, Pending>()
  constructor(private readonly send: Send) {}

  begin(attempt: Reservation, fail: (error: unknown) => void): Ticket {
    const { sourceImage } = attempt
    const admitted = Promise.withResolvers<void>()
    const prepared = Promise.withResolvers<RestoreImage>()
    const released = Promise.withResolvers<void>()
    const drop = () => this.pending.delete(sourceImage)
    const ticket: Ticket = {
      admitted: admitted.promise,
      shared: attempt.threaded
        ? {
            admitted: admitted.promise,
            copy: () => {
              const copied = Promise.withResolvers<void>()
              this.send({ kind: RestoreStep.COPY, attempt })
              entry.copied = copied
              return copied.promise
            },
          }
        : undefined,
      prepare: (transport, request, parent) => {
        entry.parent = parent
        this.send({
          kind: RestoreStep.PREPARE,
          attempt,
          payload: {
            kind: "spawn",
            root: attempt.root,
            sourceImage,
            id: attempt.id,
            attachment: attempt.attachment,
            transport,
            request,
            contextKey: attempt.contextKey,
            cloned: true,
            cwdStaged: true,
            parentContextKey: parent.contextKey,
            parentCaller: parent.caller,
          },
        })
        return prepared.promise
      },
      restore: (ready, expire) => {
        entry.ready = ready
        entry.expire = expire
        this.send({ kind: RestoreStep.RESTORE, attempt })
      },
      failed: () => entry.control !== undefined && Atomics.load(entry.control, 0) !== SUCCESS,
      failure: () => {
        if (!entry.control) return
        const errno = Atomics.load(entry.control, 0)
        if (errno === SUCCESS) return
        // Abort immediately. FAILED may still be in the owner's FIFO behind this turn.
        return (entry.observed ??= new ProcessError(
          errno === ENOMEM ? ENOMEM : EAGAIN,
          "fork: child restore failed",
        ))
      },
      rollback: async (reason) => {
        entry.cancelling = true
        admitted.resolve()
        if (entry.parent) prepared.reject(reason)
        try {
          this.send({
            kind: RestoreStep.ROLLBACK,
            attempt,
            message: describeFailures([reason]),
            observedFailure: entry.observed !== undefined && reason === entry.observed,
          })
          await released.promise
        } finally {
          entry.copied?.resolve()
          drop()
        }
      },
      adopt: (stamp) => {
        drop()
        this.send({ kind: RestoreStep.ADOPT, attempt, stamp })
      },
    }
    const entry: Pending = { attempt, admitted, prepared, released, ticket, fail }
    this.pending.set(sourceImage, entry)
    this.send({ kind: RestoreStep.BEGIN, attempt })
    return ticket
  }

  private find(key: Reservation) {
    const entry = this.pending.get(key.sourceImage)
    if (!entry) return
    const a = entry.attempt
    if (
      a.id === key.id &&
      a.threaded?.task === key.threaded?.task &&
      a.root === key.root &&
      a.parentPid === key.parentPid &&
      a.rootPid === key.rootPid &&
      a.generation === key.generation &&
      a.pid === key.pid &&
      a.contextKey === key.contextKey
    )
      return entry
  }

  attach(image: MainRegistration, restore: RestoreRegistration): boolean {
    const entry = this.find(restore.attempt)
    if (
      !entry?.parent ||
      entry.control ||
      entry.cancelling ||
      !image.parkLane ||
      (entry.attempt.threaded && !image.copyControl) ||
      !image.vfsLaneId ||
      image.pid !== entry.attempt.pid ||
      image.root !== entry.attempt.root
    )
      return false
    entry.control = new Int32Array(restore.control)
    if (restore.exitParent) observePublication(entry, restore, entry.parent)
    entry.prepared.resolve({
      key: image.key,
      lane: image.lane,
      body: image.body,
      parkLane: image.parkLane,
      copyControl: image.copyControl,
      kickPort: image.kickPort,
      vfsLaneId: image.vfsLaneId,
    })
    return true
  }

  receive(event: RestoreControlMessage): void {
    const entry = this.find(event.attempt)
    if (!entry) return
    if (event.kind === RestoreStep.RELEASED) {
      if (!entry.cancelling) return
      if (Object.is(event.ok, true)) entry.released.resolve()
      else
        entry.released.reject(
          new Error(("error" in event && event.error) || "unproved page release"),
        )
      return
    }
    if (event.kind === RestoreStep.FAILED) {
      const failure = new ProcessError(event.errno, event.message)
      if (!entry.cancelling) return entry.fail(failure)
      // The owner kept the first signal. Retain its detail before RELEASED joins the page.
      if (entry.observed?.errno === event.errno) entry.observed.cause ??= failure
      return
    }
    if (event.kind === RestoreStep.COPIED) return entry.copied?.resolve()
    if (entry.cancelling) return
    switch (event.kind) {
      case RestoreStep.ADMITTED:
        return entry.admitted.resolve()
      case RestoreStep.EXPIRE:
        return entry.expire?.()
      case RestoreStep.READY: {
        if (!entry.ready) return
        const accept = entry.ready
        entry.ready = undefined
        this.send({ kind: RestoreStep.ACCEPTED, attempt: entry.attempt })
        accept()
        return
      }
    }
  }
}

/** Synchronous publication observations for the real directory turn. Resolve both rows
 * before entering it. No callback, message or lookup can suspend the last observation. */
function observePublication(entry: Pending, registration: RestoreRegistration, parent: OwnerImage) {
  const { exitParent } = registration
  const row = directoryState(parent.handle)
  const root = findDirectoryProcess(parent.handle, row.rootPid)
  const killed = { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL } as const
  const kill = () => {
    claimOutcome(row.signals.outcome, killed)
  }
  if (exitParent === PublicationProbe.BEFORE) entry.ticket.beforeObservation = kill
  entry.ticket.beforePublish = () => {
    if (exitParent === PublicationProbe.AFTER) kill()
    if (exitParent === PublicationProbe.CLOSING && root) {
      claimOutcome(root.signals.outcome, killed)
      settleDirectoryJobLifetimes(parent.handle.directory)
    }
  }
}
