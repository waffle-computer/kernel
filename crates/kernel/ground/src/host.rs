//! The few things that only JavaScript can do. None of them is called while this Worker has the lock.
use crate::ids::Slot;

// SAFETY: these are functions that take and give only numbers, as the page declares them. A module gets no others under
// these names.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    /// Milliseconds since the epoch, as the tables have them.
    pub safe fn now() -> f64;
    #[link_name = "woken"]
    safe fn host_woken(slot: u32);
    #[link_name = "notes"]
    safe fn host_notes();
}
/// A process of this Worker may go on. Its stack is a promise of this Worker.
pub(crate) fn woken(slot: Slot) {
    host_woken(slot.index());
}
/// The page has left something to do.
#[inline(never)]
pub(crate) fn notes() {
    host_notes();
}
