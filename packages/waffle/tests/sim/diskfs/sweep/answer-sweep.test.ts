import { expect, test } from "bun:test"
import { AnswerSweep, WrongKind, type WrongAnswer } from "./answer-sweep.js"
import { ChangeKind } from "./plain-changes.js"

/** Answer the first call as `wrong` says, and write down what happens in which order. */
async function orderOf(wrong: WrongAnswer): Promise<readonly string[]> {
  const order: string[] = []
  const sweep = new AnswerSweep({
    plan: { call: 0, wrong },
    heard: () => {},
    given: () => order.push("given"),
    answered: (isWrong) => order.push(isWrong ? "wrong" : "right"),
    ranOut: () => order.push("ran out"),
  })
  const call = async () => {
    await Promise.resolve()
    order.push("done")
    return { seq: 1n }
  }
  await sweep.call({ name: "sync", call, inputs: [{ seq: 1n }] }).catch(() => {})
  return order
}

test("a run says that its answer is wrong only once it is", async () => {
  const change = { path: ["seq"], kind: ChangeKind.HIGHER }
  expect(await orderOf({ kind: WrongKind.REFUSED, errno: 5 })).toEqual(["wrong"])
  expect(await orderOf({ kind: WrongKind.CHANGED, change })).toEqual(["done", "wrong"])
  expect(await orderOf({ kind: WrongKind.DONE_BUT_REFUSED, errno: 5 })).toEqual(["done", "wrong"])
})

test("a call that is made twice is on record before the second", async () => {
  const order = await orderOf({ kind: WrongKind.DONE_TWICE })
  expect(order).toEqual(["done", "given", "done", "wrong"])
})
