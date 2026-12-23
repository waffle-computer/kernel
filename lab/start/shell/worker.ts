/// <reference lib="webworker" />
/** The program Worker of a page whose shell is at a terminal. */
import { terminalsOf } from "../../terminals/install.ts"
import { openSession, type SessionPlan } from "../../terminals/session.ts"
import { mark } from "../marks.ts"
import { ops } from "../worker.ts"
import "./system.ts"

export interface Opened {
  readonly terminal: number
  readonly pid: number
}
/** The first programs by their terminals. */
const sessions = new Map<number, Promise<unknown>>()
ops.open = async (host, plan: SessionPlan): Promise<Opened> => {
  mark("worker: opens a session")
  const { terminal, pid, ended } = await openSession(host, terminalsOf(host.kernel), plan)
  sessions.set(terminal, ended)
  mark("worker: the shell runs")
  return { terminal, pid }
}
/** Settled when the first program on this terminal has ended. */
ops.ended = (_host, { terminal }: { terminal: number }) => sessions.get(terminal)!
