import { ThreadProperty } from "../../engine.ts"
import { FamilyProperty as Rule } from "./properties.ts"

/** Each pair of source changes has to fail the same rule. */
export const Fault = {
  WAKE: ["parent-never-woken", ThreadProperty.PROGRESS],
  STATUS: ["wrong-child-status", Rule.STATUS],
  COLLECT: ["wait-keeps-a-collected-child", Rule.WAIT],
  PID: ["wait-ignores-the-pid", Rule.WAIT],
  IGNORE: ["ignored-child-still-waitable", Rule.WAIT],
  BLOCKED: ["blocked-process-signal-dropped", Rule.SIGNAL],
  EXIT: ["exit-without-sigchld", Rule.NEWS],
  FIRST: ["last-thread-blocks-an-earlier-signal", Rule.FIRST],
  LEAVE: ["signal-stays-with-a-thread-that-leaves", ThreadProperty.PROGRESS],
  CONTINUE: ["continued-child-reported-as-exited", Rule.RESUME],
  SLEEP: ["looks-at-its-wake-word-after-the-answer", ThreadProperty.PROGRESS],
  NOTE: ["over-without-a-note", Rule.NEWS],
  MEMORY: ["exit-keeps-its-memory", Rule.LEFT],
  REPEAT: ["wait-repeats-child-news", Rule.WAIT],
  NEWS: ["job-change-without-sigchld", Rule.NEWS],
  REPEAT_CONTINUE: ["wait-repeats-continue", Rule.WAIT],
  CONTINUE_NEWS: ["continue-without-sigchld", Rule.NEWS],
  ADOPT: ["no-wake-for-an-inherited-zombie", ThreadProperty.PROGRESS],
  RESUME: ["continued-child-never-woken", ThreadProperty.PROGRESS],
} as const

export const List = {
  AT_WAIT: "families-at-wait",
  AFTER_EXIT: "families-after-exit",
  BEFORE_SLEEP: "families-before-sleep",
  LAST_THREAD: "families-last-thread",
  SIGNAL_WAIT: "families-signal-wait",
  EXIT: "families-every-end-of-exit",
} as const

export const familyLists = <Suffix extends string>(suffix: Suffix) => {
  const named = <Name extends string>(list: Name) => `${list}${suffix}` as const
  const faults = {
    [Fault.IGNORE[0]]: named(List.AT_WAIT),
    [Fault.REPEAT[0]]: named(List.AT_WAIT),
    [Fault.NEWS[0]]: named(List.AT_WAIT),
    [Fault.REPEAT_CONTINUE[0]]: named(List.AT_WAIT),
    [Fault.CONTINUE_NEWS[0]]: named(List.AT_WAIT),
    [Fault.ADOPT[0]]: named(List.AT_WAIT),
    [Fault.RESUME[0]]: named(List.BEFORE_SLEEP),
    [Fault.FIRST[0]]: named(List.LAST_THREAD),
    [Fault.LEAVE[0]]: named(List.SIGNAL_WAIT),
    [Fault.CONTINUE[0]]: named(List.AT_WAIT),
    [Fault.PID[0]]: named(List.AFTER_EXIT),
    [Fault.SLEEP[0]]: named(List.BEFORE_SLEEP),
    [Fault.NOTE[0]]: named(List.EXIT),
  }
  const short = [
    List.AT_WAIT,
    List.AFTER_EXIT,
    List.BEFORE_SLEEP,
    List.LAST_THREAD,
    List.SIGNAL_WAIT,
  ] as const
  return { faults, short: short.map((list) => named(list)) }
}
