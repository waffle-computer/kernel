/** A page that starts one Worker. */
export const heard: string[] = []
let worker: Worker

export function start(name: string): void {
  worker = new Worker("https://site.invalid/worker.js", { name, type: "module" })
  worker.onmessage = ({ data }: MessageEvent<string>) => void heard.push(data)
  worker.onerror = ({ message }) => void heard.push(`error: ${message}`)
}

export function tell(...messages: readonly string[]): void {
  for (const message of messages) worker.postMessage(message)
}

export function stop(): void {
  worker.terminate()
}

export async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return new Uint8Array(bytes).toHex()
}

/** What an empty module compiles to, or why it does not. */
export function compile(...bytes: readonly number[]): Promise<string> {
  return WebAssembly.compile(new Uint8Array(bytes)).then(
    (module) => String(WebAssembly.Module.exports(module).length),
    (error: Error) => error.name,
  )
}

export function say(word: string): void {
  console.warn("the page says", word)
}
