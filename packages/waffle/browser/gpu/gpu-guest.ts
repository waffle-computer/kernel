/**
 * The GPU half of a program Worker, loaded only for an image that has or imports the service.
 * `waffle()` builds this entry as one file with its own copy of what it shares with the Worker.
 */
export { createAbsentGraphicsGuest, createGraphicsGuest } from "./guest.js"
export { realmState } from "../worker/realm-state.js"
