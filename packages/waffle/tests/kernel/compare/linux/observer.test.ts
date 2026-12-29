import { expect, test } from "bun:test"
import { constants } from "node:os"
import { Sys } from "./numbers.ts"
import { Observer } from "./observer.ts"
import { LEFT, OBSERVER, type Sandbox, WAITS } from "./sandbox.ts"

function observerWith(answer: ReturnType<Sandbox["call"]>) {
  const sent: number[] = []
  const finished: number[] = []
  const observer = new Observer({
    addressOf: (_, at) => at,
    get: () => new Uint8Array(),
    put: () => {},
    call: (caller, number) => {
      expect(caller).toBe(OBSERVER)
      sent.push(number)
      return answer
    },
    finishObserver: (number) => {
      finished.push(number)
      return BigInt(OBSERVER.pid)
    },
  })
  return { observer, sent, finished }
}

test("a delayed Linux observer reply is read without issuing a second call", () => {
  const { observer, sent, finished } = observerWith(WAITS)
  expect(observer.sys(Sys.GETPID, [])).toBe(OBSERVER.pid)
  expect(sent).toEqual([Sys.GETPID])
  expect(finished).toEqual(sent)
})

test("a Linux observer that exited cannot answer the call", () => {
  const { observer, sent, finished } = observerWith(LEFT)
  expect(() => observer.tried(Sys.GETPID, [])).toThrow(
    `Linux observer exited during call ${Sys.GETPID}`,
  )
  expect(sent).toEqual([Sys.GETPID])
  expect(finished).toEqual([])
})

test("an immediate Linux observer error keeps its native errno", () => {
  const errno = -constants.errno.EBADF
  const { observer, finished } = observerWith(BigInt(errno))
  expect(observer.tried(Sys.FSTAT, [])).toBe(errno)
  expect(finished).toEqual([])
})
