import { Head } from "../../../../kernel/tables/store.ts"
import { AT } from "../../lock/tables.ts"
import { CallWatch, Called, DISK_WAKE } from "../calls.ts"
import { Saw } from "./plan.ts"

const FILE = AT.base + Head.FILE_STATE

export class RestWatch extends CallWatch {
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    if (address === FILE) this.watching.note(Saw.FILE, now)
    if (address !== DISK_WAKE) return
    this.watching.note(Saw.WAKES)
    // Last, because the next note of whoever calls says that it has woken the one who sleeps.
    this.watching.note(Called.CHANGED, address)
  }
}
