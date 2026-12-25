//! `signalfd`: signals that a program reads. They wait where they wait for a handler, so a read takes them from there.
use ground::ids::{SignalFileId, Slot};
use ground::tables::processes::SignalSet;

/// Of the signals that wait for this thread, those that the file is for.
#[inline(always)]
fn waiting(file: SignalFileId, thread: Slot) -> SignalSet {
    let row = thread.row();
    let shared = row.home().get().row().shared().get();
    row.pending()
        .get()
        .and(shared)
        .within(file.row().mask().get())
}
#[inline(always)]
pub fn has_any(file: SignalFileId, thread: Slot) -> bool {
    !waiting(file, thread).is_empty()
}
