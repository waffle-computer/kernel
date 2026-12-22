/** `web/src/engine-host.js` of bun-wasm, which `lab/combined/browsers.ts` finds. Only what is used here. */
declare module "bun-wasm/engine-host" {
  export function startEngineHost(options: {
    readonly instance: WebAssembly.Instance
    readonly processWake?: Int32Array
    readonly moduleUrls: "blob" | "data"
    readonly fetch?: typeof fetch
    readonly isExecutionUnwind?: (error: unknown) => boolean
    readonly onExit: (code: number) => void
  }): Promise<number>
}
