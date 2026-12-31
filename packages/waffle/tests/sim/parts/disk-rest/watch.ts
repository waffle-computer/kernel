import { Head } from "../../../../kernel/tables/store.ts"
import { AT } from "../../lock/tables.ts"
import { CallWatch } from "../calls.ts"
import { Saw } from "./plan.ts"

const [WAKE, FILE] = [AT.base + Head.DISK_WAKE, AT.base + Head.FILE_STATE] as const

export class RestWatch extends CallWatch {
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    if (address === WAKE) this.watching.note(Saw.WAKES)
    if (address === FILE) this.watching.note(Saw.FILE, now)
  }
}
