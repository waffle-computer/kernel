//! What programs change while another tab has the volume's file. Nobody can save it then, so the disk Worker has to hear of it.
use super::begin;
use crate::saves::has_changes;
use abi::layout::DiskState;
use abi::{Answer, Refusal};
use ground::ids::InodeId;
use ground::lock::{self, Quiet};
use ground::tables::store::head;
use ground::word::Named;

/// From now on the first change that would be lost with this memory wakes the disk Worker. Answers 1 when there is one already, and
/// then nothing wakes it. Nobody is changing anything meanwhile. In the middle of that first change the answer can still be no. And it
/// must not be yes before the change is over: when its Worker ends there, the change is taken back, and the next one would wake nobody.
///
/// With `is_saving` a save of the disk Worker is not over. What that has taken would be lost, and is in no list any more.
///
/// With `looks_again` it looks soon, and without being woken. Then a file without a name, which a program may change all the time, wakes
/// it only once.
#[unsafe(no_mangle)]
pub extern "C" fn listen_for_change(caller: u32, is_saving: u32, looks_again: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me, |locked| {
        let is_late = is_saving != 0 || is_any_unsaved(locked.quiet());
        let is_awake = is_late || (looks_again != 0 && has_changes());
        let state = if is_awake {
            DiskState::Awake
        } else {
            DiskState::Idle
        };
        // This Worker is the one that sleeps, and programs only wake it.
        head().disk_state().without_lock().store(state);
        Ok::<_, Refusal>(is_late)
    })
    .into()
}
/// Whether a file that has a name was changed. One without is gone with its programs. A name that goes away changes its directory.
#[inline(always)]
fn is_any_unsaved(_: Quiet) -> bool {
    let mut next = InodeId::from_word(head().dirty_inodes().get());
    while let Some(inode) = next {
        let row = inode.row();
        if !row.links().is(0) {
            return true;
        }
        next = InodeId::from_word(row.dirty().get());
    }
    false
}
