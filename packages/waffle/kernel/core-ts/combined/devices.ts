import { Device } from "../../abi/file-calls.ts"
const RANDOM_CHUNK = 65536


export function readDevice(rdev: number, into: Uint8Array): number {
  if (rdev === Device.NULL) return 0
  if (rdev !== Device.RANDOM && rdev !== Device.URANDOM) {
    into.fill(0)
    return into.length
  }
  for (let at = 0; at < into.length; at += RANDOM_CHUNK) {
    const chunk = new Uint8Array(Math.min(RANDOM_CHUNK, into.length - at))
    into.set(crypto.getRandomValues(chunk), at)
  }
  return into.length
}
