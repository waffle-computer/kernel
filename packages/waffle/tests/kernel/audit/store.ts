import { Head } from "../../../kernel/tables/store.ts"
import { checkAnswers } from "./answers.ts"
import { checkInodes } from "./inodes.ts"
import { listsOf } from "./lists.ts"
import { namesOf } from "./names.ts"
import { checkHighWater, checkPages } from "./pages.ts"
import { MOST_PROBLEMS, type Tables } from "./tables.ts"

export interface Locked extends Tables {
  /** Needed where other Workers may change them meanwhile. */
  readonly lock?: { take(): void; drop(): void }
}
/** Every broken rule in the shared state. Holds the lock, so other Workers may go on running. */
export function check(tables: Locked): string[] {
  tables.lock?.take()
  try {
    return checkHeld(tables)
  } finally {
    tables.lock?.drop()
  }
}
/** The caller owns the lock throughout the inspection. */
export function checkHeld(store: Tables): string[] {
  const { w } = store
  const bad: string[] = []
  const say = (text: string): void => void (bad.length < MOST_PROBLEMS && bad.push(text))
  if (w[Head.UNDO] !== 0) say(`undo log has ${w[Head.UNDO]} entries`)
  if ((w[Head.NAMES]! & 1) !== 0) say("names are open")
  if ((w[Head.MOVED]! & 1) !== 0) say("names that move are open")
  const lists = listsOf(store, say)
  const tree = namesOf(store, lists, say)
  const inUse = checkHighWater(w, say)
  inUse("dentry slot", Head.DENTRY_HIGH, tree.slots)
  inUse("inode", Head.INODE_HIGH, tree.reached)
  const pages = checkInodes(store, lists, tree, say)
  checkPages(store, lists, pages, say)
  checkAnswers(store, say)
  return bad
}
