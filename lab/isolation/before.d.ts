/** The version to compare with, which `costs.ts` and `call-costs.ts` put in. */
declare module "#before" {
  export const prepare: typeof import("../combined/prepare.ts").prepare
  export const makeSide: typeof import("./call-costs-side.ts").makeSide
}
