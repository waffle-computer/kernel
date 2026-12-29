/** What holds in every part of the kernel. */
import { AT } from "../lock/tables.ts"
import { LockProperty } from "../lock/properties.ts"
import { LockRules } from "../lock/rules.ts"
import { brokenRules } from "../../kernel/audit/rules.ts"
import { Files, Kernel, PAGE_OWNER } from "../../kernel/core.ts"
import type { Note, Rules } from "../threads.ts"
import { CALLED, Calls } from "./calls.ts"

/** The rules of the kernel's tables find nothing, once nobody runs any more. */
export const TABLES = "parts.tables"
export const PartProperty = {
  CALLED,
  TABLES,
  ALONE: LockProperty.ALONE,
  FREE: LockProperty.FREE,
} as const

export class PartRules {
  readonly lock: LockRules
  readonly calls: Calls
  /** `page` is the actor that may take the lock from somebody who is gone. */
  constructor(
    private readonly rules: Rules,
    page: number,
  ) {
    this.lock = new LockRules(rules, page)
    this.calls = new Calls(rules)
  }
  add(note: Note): void {
    this.lock.add(note)
    this.calls.add(note)
  }
  /** The page has undone or finished what this actor left. */
  buried(actor: number): void {
    this.lock.sleepers.forget(actor)
    this.calls.buried(actor)
  }
  /** `more` is what is wrong in tables of the part itself. */
  end(memory: SharedArrayBuffer, more: readonly string[] = []): void {
    this.lock.end()
    const tables = new Kernel(memory, AT, PAGE_OWNER)
    const [wrong] = brokenRules(tables, new Files(memory, AT, PAGE_OWNER + 1)).concat(more)
    this.rules.always(TABLES, wrong === undefined, "the tables do not fit together", wrong)
  }
}
