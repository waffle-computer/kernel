/** Builds the page and the Workers of a checkout, to compare them with those of another one. Usage: dist.ts CHECKOUT OUT */
const [checkout, out] = process.argv.slice(2) as [string, string]
const { buildInto } = (await import(`${checkout}/lab/combined/browsers.ts`)) as typeof import("../../combined/browsers.ts")
await buildInto(out, undefined, `${checkout}/lab/terminals`)

export {}
