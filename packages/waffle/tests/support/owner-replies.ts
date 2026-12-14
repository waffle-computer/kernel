import type { OwnerPageType } from "../../proc/owner/message-types.js"
import type { OwnerPageMessage } from "../../proc/owner/service.js"
import { ProcessError, ProcessErrno } from "../../proc/types.js"

type Reply = Extract<
  OwnerPageMessage,
  {
    type:
      | typeof OwnerPageType.SIGNAL_RESULT
      | typeof OwnerPageType.EXEC_COMMITTED
      | typeof OwnerPageType.EXEC_SEALED
  }
>
interface Pending {
  resolve(reply: Reply): void
  reject(error: Error): void
}

function checked(reply: Reply) {
  if (!reply.ok) throw new ProcessError(reply.errno ?? ProcessErrno.INVAL, `${reply.type} failed`)
  return reply
}

/** The service posts inline. Only store its answer in that stack, so exceptions from
 * observation never turn into owner faults. A Worker instead settles an async waiter. */
export class OwnerReplies {
  private readonly pending = new Map<number, Pending>()
  private failure?: Error
  private next = 1

  checkOpen() {
    if (this.failure) throw this.failure
  }

  id() {
    this.checkOpen()
    return this.next++
  }

  receive(reply: Reply) {
    const entry = this.pending.get(reply.id)
    if (!entry) return // Fire-and-forget terminal targets.
    this.pending.delete(reply.id)
    entry.resolve(reply)
  }

  fail(error: Error) {
    this.failure ??= error
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  request(thread: boolean, send: (id: number) => void): Reply | Promise<Reply> {
    const id = this.id()
    if (thread) {
      const waiter = Promise.withResolvers<Reply>()
      this.dispatch(id, waiter, send)
      return waiter.promise.then(checked)
    }
    let result: Reply | Error | undefined
    this.dispatch(
      id,
      {
        resolve(reply) {
          result = reply
        },
        reject(error) {
          result = error
        },
      },
      send,
    )
    if (result instanceof Error) throw result
    if (!result) {
      this.pending.delete(id)
      throw new Error("missing in-process owner reply")
    }
    return checked(result)
  }

  private dispatch(id: number, entry: Pending, send: (id: number) => void) {
    this.pending.set(id, entry)
    try {
      send(id)
    } catch (error) {
      this.pending.delete(id)
      entry.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }
}
