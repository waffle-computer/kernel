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
    if (isOver) return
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

function dueNow(realm: Realm): readonly (() => void)[] {
  return timersDue(realm).concat(waitsDue(realm), messagesDue(realm), endsDue(realm))
}
const timersDue = ({ baton, timers }: Realm): (() => void)[] =>
  Array.from(timers)
    .filter(([, { at }]) => at <= baton.clock)
    .map(([id, { run }]) => () => {
      timers.delete(id)
      run()
    })
const waitsDue = ({ baton, promised }: Realm): (() => void)[] =>
  Array.from(promised)
    .filter(({ waiter, at }) => at <= baton.clock || baton.isNotified(waiter))
    .map((wait) => () => {
      const how = baton.isNotified(wait.waiter) ? Wake.OK : Wake.TIMED_OUT
      promised.delete(wait)
      baton.dequeue(wait.waiter)
      wait.settle(how)
    })
function messagesDue({ baton, mail, receive }: Realm): (() => void)[] {
  if (!receive) return []
  return Array.from(mail.due(baton.me), (letter) => () => {
    const { from, data } = mail.take(letter)
    receive(from, data)
  })
}
const endsDue = ({ baton, mourners }: Realm): (() => void)[] =>
  Array.from(mourners)
    .filter(([actor]) => baton.statusOf(actor) === Status.DEAD)
    .map(([actor, tell]) => () => {
      mourners.delete(actor)
      for (const one of tell) one()
    })
const nextLimit = ({ timers, promised }: Realm): number =>
  Math.min(...Array.from(timers.values(), ({ at }) => at), ...Array.from(promised, ({ at }) => at))
