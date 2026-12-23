/** Adds the loop checks to a program with main's own tool, and writes the receipt that main asks for beside it. Usage: prepare-main.ts CHECKOUT NAME.wasm */
const [checkout, file] = process.argv.slice(2) as [string, string]
const packageRoot = `${checkout}/packages/waffle`
type Prepare = (source: Uint8Array, profile: string) => Promise<{ readonly bytes: Uint8Array; readonly receipt: unknown }>
const { loadWafflify } = (await import(`${packageRoot}/interrupt/wafflify-prepare.ts`)) as { loadWafflify(tool: URL): Promise<Prepare> }
const { InterruptProfile } = (await import(`${packageRoot}/core/interrupt-profile.ts`)) as { InterruptProfile: { Ordinary: string } }
const prepare = await loadWafflify(new URL(`file://${packageRoot}/interrupt/wafflify-prepare.wasm`))
const { bytes, receipt } = await prepare(new Uint8Array(await Bun.file(file).arrayBuffer()), InterruptProfile.Ordinary)
await Bun.write(file, bytes)
await Bun.write(file.replace(/wasm$/, "json"), JSON.stringify(receipt))
export {}
