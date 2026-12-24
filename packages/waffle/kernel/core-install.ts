/**
 * The other half of `core.ts`. Loading this file adds terminals, sockets, events, FIFOs and locks to every kernel that is
 * made afterwards. All scripts of one system must load it: whoever lets go of the lock does what the page has left to do
 * for its terminals.
 */
export { addedTo, watchesFor } from "./core-ts/terminals/install.ts"
