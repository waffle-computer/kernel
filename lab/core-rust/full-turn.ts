/**
 * A program runs out of stack at the moment when it gives way and the host asks for a turn of the event loop. Only that
 * program may end. Needs no Rust. Usage: bun full-turn.ts
 */
import { boot } from "../combined/check.ts"
import { sh } from "../combined/driver.ts"

const HANG_MS = 5000
const SIGSEGV_STATUS = 139
let isFull = false
let asked = 0
const host = await boot(undefined, {
  askTurn: (turn) => {
    if (isFull) {
      isFull = false
      asked++
      // What an engine throws when a call finds no more stack.
      throw new RangeError("Maximum call stack size exceeded.")
    }
    setImmediate(turn)
  },
})
const LOOP = "i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done; echo done"
async function within<T>(work: Promise<T>): Promise<T | undefined> {
  return Promise.race([work, Bun.sleep(HANG_MS).then(() => undefined)])
}
await sh(host, "echo warm")
isFull = true
const cut = await within(sh(host, LOOP))
const next = await within(sh(host, LOOP))
const right = asked === 1 && cut?.status === SIGSEGV_STATUS && next?.out === "done\n"
console.log(right ? "right" : "WRONG", { asked, cut: cut?.status ?? "HANG", next: next?.out ?? "HANG" }, right ? "" : host.describe())
process.exit(right ? 0 : 1)
