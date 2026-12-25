/** An actor's event loop: whatever is due, one at a time, until its program is over. */
import type { Baton } from "./baton.ts"
import { below, C, Status } from "./control.ts"
import { type Realm, Wake } from "./realm.ts"

export async function live(realm: Realm, program: () => void | Promise<void>): Promise<void> {
  // Also when it is through at once: a promise that it has left behind may fail only after that.
  const running = Promise.resolve(program())
  const { baton } = realm
  let isOver = false
  running.then(
    () => (isOver = true),
    (error: unknown) => realm.fail(error),
  )
  for (;;) {
    // Everything that promises had to do comes before the next event.
    await turn()
    if (realm.failure) throw realm.failure.error
    if (baton.over) throw baton.over
    // No event comes after its end.
    if (isOver || baton.isEnded) return
    const due = dueNow(realm)
    if (due.length > 0) handle(realm, anyOf(due, baton))
    else baton.idle(nextLimit(realm))
  }
}
export const turn = (): Promise<void> => new Promise((resolve) => void setImmediate(resolve))
const anyOf = <T>(all: readonly T[], { c }: Baton): T =>
  all[all.length === 1 ? 0 : below(c, C.FAULTS, all.length)]!

/** An error in one event does not keep the next one away. */
function handle(realm: Realm, event: () => void): void {
  try {
    event()
  } catch (error) {
    if (realm.baton.over) throw realm.baton.over
    realm.fail(error)
  }
}

/** Something that can happen now, unless there is something earlier in the same queue. */
interface Due {
  readonly queue: unknown
  readonly at: number
  readonly run: () => void
}
/** The next one of each queue. In which order the queues come is open, as in a browser. */
function dueNow(realm: Realm): readonly (() => void)[] {
  const next = new Map<unknown, Due>()
  const all = timersDue(realm).concat(waitsDue(realm), messagesDue(realm), endsDue(realm))
  for (const due of all) {
    const first = next.get(due.queue)
    // Of two with the same time, the one that was there earlier.
    if (!first || due.at < first.at) next.set(due.queue, due)
  }
  return Array.from(next.values(), ({ run }) => run)
}
const timersDue = ({ baton, timers }: Realm): Due[] =>
  Array.from(timers)
    .filter(([, { at }]) => at <= baton.clock)
    .map(([id, { queue, at, run }]) => ({
      queue,
      at,
      run() {
        timers.delete(id)
        run()
      },
    }))
/** Those that sleep for one word are woken in the order in which they fell asleep, and all whose time is over in that of their times. */
const waitsDue = ({ baton, promised }: Realm): Due[] =>
  Array.from(promised)
    .filter(({ waiter, at }) => at <= baton.clock || baton.isNotified(waiter))
    .map((wait) => {
      const isNotified = baton.isNotified(wait.waiter)
      return {
        queue: isNotified ? wait.word : promised,
        at: isNotified ? 0 : wait.at,
        run() {
          promised.delete(wait)
          baton.dequeue(wait.waiter)
          wait.settle(isNotified ? Wake.OK : Wake.TIMED_OUT)
        },
      }
    })
function messagesDue({ baton, mail, receive }: Realm): Due[] {
  if (!receive) return []
  return Array.from(mail.due(baton.me), (letter) => ({
    queue: `message ${letter}`,
    at: 0,
    run() {
      const { from, data } = mail.take(letter)
      receive(from, data)
    },
  }))
}
const endsDue = ({ baton, mourners }: Realm): Due[] =>
  Array.from(mourners)
    .filter(([actor]) => baton.statusOf(actor) === Status.DEAD)
    .map(([actor, tell]) => ({
      queue: `end of ${actor}`,
      at: 0,
      run() {
        mourners.delete(actor)
        for (const one of tell) one()
      },
    }))
const nextLimit = ({ timers, promised }: Realm): number =>
  Math.min(...Array.from(timers.values(), ({ at }) => at), ...Array.from(promised, ({ at }) => at))
