/** Far above what any limited engine allows, so reaching it means this engine has no limit. */
const UNLIMITED = 2000
/** A Worker that stopped just before can give its memory back after the first pass. */
const REFILL_MS = 5

const held: WebAssembly.Memory[] = []

/** Takes every memory the page has left. Stopping this Worker gives them all back. */
function fill() {
  try {
    while (held.length < UNLIMITED) held.push(new WebAssembly.Memory({ initial: 1, maximum: 1 }))
  } catch {
    return true
  }
  return false
}

const limited = fill()
if (limited) setInterval(fill, REFILL_MS)
self.postMessage({ limited, held: held.length })
