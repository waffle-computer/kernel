/** Stands in for `interrupt/wafflify.ts`, which loads its code from the host. No program here forks. */
export class WafflifyMemoryError extends Error {}

export function pageCompanionSynthesizer() {
  return {
    synthesize: () => Promise.reject(new Error("No simulated program forks")),
    dispose() {},
  }
}
