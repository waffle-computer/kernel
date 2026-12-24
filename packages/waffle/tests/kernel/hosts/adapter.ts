/** What the program `jsguest` brings along in the suite `package`. It prints the script that it is given, instead of running it. */
import type { GuestMemory } from "../../../kernel/abi/wire.ts"
import type { MakeAdapter } from "../../../kernel/lane/adapters.ts"

/** Of what the program offers to its JavaScript, see `jsguest.c`. */
interface Offered {
  js_room(bytes: number): number
  js_write(fd: number, from: number, bytes: number): number
}
const STDOUT = 1

function printed(guest: GuestMemory, from: number, length: number): Uint8Array {
  const text = new TextDecoder().decode(guest.take(from >>> 0, length >>> 0))
  return new TextEncoder().encode(`adapter: ${text}\n`)
}
const makeAdapter: MakeAdapter = (guest) => {
  let program: Offered
  const run = (from: number, length: number): number => {
    const bytes = printed(guest, from, length)
    const at = program.js_room(bytes.length)
    guest.bytes.set(bytes, at)
    return program.js_write(STDOUT, at, bytes.length) === bytes.length ? 0 : 1
  }
  return {
    imports: { js: { run } },
    start: (exports) => void (program = exports as unknown as Offered),
  }
}
export default makeAdapter
