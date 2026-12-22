import { copyCosts } from "./bytes.ts"
import { startCosts } from "./starts.ts"

const load = async (name: string): Promise<ArrayBuffer> => (await fetch(`${name}.wasm`)).arrayBuffer()
Object.assign(globalThis, { costs: async () => ({ copies: await copyCosts(load), starts: await startCosts(load) }) })
