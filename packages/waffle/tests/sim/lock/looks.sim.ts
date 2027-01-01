/** The lists of orders leave out a look of the page that is the same as one before. Anything new in between keeps it. */
import { describe, expect, test } from "bun:test"
import { Head } from "../../../kernel/tables/store.ts"
import { type Access, Op } from "../engine.ts"
import { Happened, type Note } from "../threads.ts"
import { AT } from "./tables.ts"
import { Looks } from "./turns/looks.ts"
import { N } from "./turns/plan.ts"
import { For, LOCK, MICROSECONDS, Seen } from "./watch.ts"

const [WRITER, WAITER, PAGE] = [0, 1, 2] as const
const MARK = AT.base + Head.RETIRED
const TAKEN = 1
/** The three accesses of a look. */
const LEFT_OUT = [true, true, true] as const
const KEPT = [false, false, false] as const

/** A run that somebody writes down. Each access takes a microsecond. */
class Story {
  private readonly accesses: Access[] = []
  private readonly notes: Note[] = []
  private at = 0
  does(actor: number, op: Op, address: number, value = TAKEN): this {
    this.at++
    const step = this.accesses.length + 1
    this.accesses.push({ actor, op, memory: 0, address, value, step, own: step })
    return this
  }
  says(actor: number, kind: number, a = 0, b = 0): this {
    this.notes.push({ actor, kind, a, b, d: 0, step: this.accesses.length, at: this.at })
    return this
  }
  passes(ms: number): this {
    this.at += ms * MICROSECONDS
    return this
  }
  /** A call finds the lock taken. */
  look(call = 0): this {
    return this.says(PAGE, N.LOOKS, call)
      .does(PAGE, Op.LOAD, MARK, 0)
      .does(PAGE, Op.CHANGE, LOCK)
      .says(PAGE, N.ASKS)
      .does(PAGE, Op.LOAD, LOCK)
      .says(PAGE, N.ASKED)
  }
  /** Whether each access of the last look is left out. */
  lastLook(): readonly boolean[] {
    const looks = new Looks(PAGE, this.notes)
    return this.accesses.map((access) => looks.advance(access)).slice(-LEFT_OUT.length)
  }
}

describe("a look that is the same as the one before is left out", () => {
  test("when nothing happens in between", () => {
    expect(new Story().look().lastLook()).toEqual(KEPT)
    expect(new Story().look().look().lastLook()).toEqual(LEFT_OUT)
  })
  test("when only another call has looked in between", () => {
    expect(new Story().look().look(1).lastLook()).toEqual(KEPT)
    expect(new Story().look().look(1).look().lastLook()).toEqual(LEFT_OUT)
  })
  test("while somebody still sleeps", () => {
    const story = new Story().does(WAITER, Op.WAIT, LOCK)
    story.says(WAITER, Seen.SLEEPS, For.LOCK, 50 * MICROSECONDS)
    expect(story.look().passes(10).look().lastLook()).toEqual(LEFT_OUT)
  })
})

type News = (story: Story) => Story
const inBetween: Readonly<Record<string, News>> = {
  "another actor's access": (story) => story.does(WRITER, Op.READ, MARK),
  "a store of the page": (story) => story.does(PAGE, Op.WRITE, MARK),
  "a wake by the page": (story) => story.does(PAGE, Op.NOTIFY, LOCK),
  "a swap of another word": (story) => story.does(PAGE, Op.CHANGE, MARK),
  "a changed lock": (story) => story.says(PAGE, Seen.LOCK, TAKEN, 0),
  "a death": (story) => story.says(WRITER, Happened.DIED),
  "a pause": (story) => story.says(PAGE, Happened.HELD, MICROSECONDS),
  "a mark of retirement": (story) => story.says(PAGE, Seen.MARK, 1, 1),
  "a call that begins": (story) => story.says(PAGE, N.CALLS, 1),
  "a call that ends": (story) => story.says(PAGE, N.OVER, 1),
}
describe("the same look is kept", () => {
  test.each(Object.entries(inBetween))("after %s", (_, news) => {
    expect(news(new Story().look()).look().lastLook()).toEqual(KEPT)
  })
  test("after the end of somebody's sleep", () => {
    const story = new Story().does(WAITER, Op.WAIT, LOCK)
    story.says(WAITER, Seen.SLEEPS, For.LOCK, 5 * MICROSECONDS)
    expect(story.look().passes(10).look().lastLook()).toEqual(KEPT)
    expect(story.look().lastLook()).toEqual(LEFT_OUT)
  })
  test("in two parts when somebody's sleep ends in the middle of a look", () => {
    const sleeping = () => new Story().says(WAITER, Seen.SLEEPS, For.LOCK, 5).look()
    expect(sleeping().look().lastLook()).toEqual([true, true, false])
    expect(sleeping().look().look().lastLook()).toEqual([false, false, true])
    expect(sleeping().look().look().look().lastLook()).toEqual(LEFT_OUT)
  })
  test("after the end of somebody's pause", () => {
    const story = new Story().says(WRITER, Happened.HELD, 5 * MICROSECONDS)
    expect(story.look().passes(10).look().lastLook()).toEqual(KEPT)
  })
})
