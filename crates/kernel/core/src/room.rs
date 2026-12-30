//! Reclaim files left by a last close that couldn't get the lock again.
use crate::names::{next_to_free, reap_apart};
use crate::needs::Need;
use crate::pages::Halt;
use crate::writes::Stopped;
use abi::Refusal;
use abi::layout::Errno;
use ground::edit::{Edit, edit, edit_hot};
use ground::host;
use ground::ids::Owner;
use ground::lock::{Ending, Outside};

/// Check the queue under the lock that found the shortage. Checking after rollback
/// could miss a file freed on unlock and return a stale refusal.
///
/// `work` runs again after a cleanup and reads its input anew. If it writes over that input, it has to call [`before_reuse`] before.
#[inline(always)]
pub fn with_room<const HOT: bool, T, E: Ending + Into<Stopped>>(
    outside: &mut Outside,
    worker: Owner,
    work: impl Fn(Edit) -> Result<T, E>,
) -> Result<T, E> {
    loop {
        let mut pending = false;
        let attempt = |edit: Edit| {
            let result = work(edit);
            pending = result
                .as_ref()
                .is_err_and(|error| lacks_space((*error).into(), worker))
                && next_to_free(*edit).is_some();
            result
        };
        let result = if HOT {
            edit_hot(outside, worker, attempt)
        } else {
            edit(outside, worker, attempt)
        };
        if !pending {
            return result;
        }
        reclaim(outside, worker)?;
    }
}

#[inline(always)]
fn lacks_space(error: Stopped, worker: Owner) -> bool {
    match error {
        Stopped::Room(_) | Stopped::Halt(Halt::Refused(Refusal::Errno(Errno::ENOSPC))) => true,
        Stopped::Halt(Halt::Refused(Refusal::Needs)) => Need::is_for_room(worker.area()),
        _ => false,
    }
}

/// The next try needs what the call was given. Where a try writes over that, this comes first: no file waits then, so nothing
/// later in the same change begins anew.
#[inline(always)]
pub fn before_reuse(edit: Edit) -> Result<(), Refusal> {
    if next_to_free(*edit).is_some() {
        return Err(Need::Room(0).note(edit.worker().area()));
    }
    Ok(())
}

/// The failed edit has rolled back. Each batch gives the lock back. A busy
/// lock follows the original call's retry path, without a disk round trip.
#[inline(never)]
fn reclaim(outside: &mut Outside, worker: Owner) -> Result<(), Refusal> {
    let ms = host::now(outside);
    while edit(outside, worker, |edit| {
        Ok::<_, Refusal>(reap_apart(edit, ms))
    })? {}
    Ok(())
}
