/** The version to compare with, which `costs.ts` puts in. */
declare module "#before" {
  export const prepare: typeof import("../combined/prepare.ts").prepare
}
