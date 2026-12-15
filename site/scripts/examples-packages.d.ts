// Published program packages live in waffle-computer/build-recipes. Site examples
// import @waffle-os/base against the local runtime's ProgramPackage contract.
declare module "@waffle-os/base" {
  export const base: import("@waffle-os/runtime/programs").ProgramPackage
}
