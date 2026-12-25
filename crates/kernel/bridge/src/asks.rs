//! Calls with a path may need a name that only the page can bring. The kernel says so, and the call waits and is made again.
use crate::turns::caller;
use crate::waits::Handled;
use crate::{Here, disk, host, once_free};
use abi::layout::kernel::NONE;
use abi::{Answer, Failure, RefusalOf, StopOf};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn ask(caller: u32, first: i32, second: i32) -> Reply;
        pub safe fn asked_over(caller: u32);
        pub safe fn leave_starts(caller: u32, second: i32) -> Answer;
    }
}

/// Where the paths of a call begin: descriptors or `AT_CWD`. A call that waits keeps those directories, because another thread may
/// leave them.
#[derive(Clone, Copy)]
pub struct Starts {
    first: i32,
    second: i32,
}
impl Starts {
    /// Of a call without a path.
    pub const NOWHERE: Starts = Starts::at(NONE);
    #[inline(always)]
    pub const fn at(directory: i32) -> Starts {
        Starts::both(directory, NONE)
    }
    #[inline(always)]
    pub const fn both(first: i32, second: i32) -> Starts {
        Starts { first, second }
    }
}

/// As [`once_free`](crate::once_free), for a call with a path.
#[inline(always)]
pub fn once_there(starts: Starts, mut call: impl FnMut() -> Answer) -> Here<u32> {
    let Starts { first, second } = starts;
    let mut has_asked = false;
    let mut asked_disk = 0;
    let told = loop {
        match call().result() {
            Ok(value) => break Some(Ok(value)),
            Err(RefusalOf::Errno(failure)) => break Some(Err(failure)),
            Err(RefusalOf::NotHere) => break None,
            Err(RefusalOf::Busy) => host::wait_for_lock(),
            Err(RefusalOf::FromPage) => {
                has_asked = true;
                if let Err(failure) = Failure::from_wait(bring(first, second)) {
                    break Some(Err(failure));
                }
            }
            Err(RefusalOf::Needs) => {
                if let Err(failure) = disk::bring(asked_disk) {
                    break Some(Err(failure));
                }
                asked_disk += 1;
            }
        }
    };
    if has_asked {
        kernel::asked_over(caller());
        leave(first, second, told.is_none());
    }
    told
}
/// The call no longer needs its directories, or the import that was there before goes on from them.
#[inline(never)]
fn leave(first: i32, second: i32, goes_on: bool) {
    if goes_on {
        host::goes_on_from(first, second);
    } else if once_free(|| kernel::leave_starts(caller(), second)).is_none() {
        // That lets go of all that the thread keeps. An `open` that has kept a FIFO finds that, and opens it once more.
        host::let_go();
    }
}
/// Asks the page and waits until something has woken the program. 0 to make the call again, or the errno that ends it.
#[inline(never)]
fn bring(first: i32, second: i32) -> i32 {
    let seen = loop {
        match kernel::ask(caller(), first, second).result() {
            Err(StopOf::NotYet(seen)) => break seen,
            // A thread keeps its directories first, which takes the lock.
            Err(StopOf::Refused(RefusalOf::Busy)) => host::wait_for_lock(),
            _ => return 0,
        }
    };
    let waited = host::wait(seen, f64::INFINITY, false, Handled::GoesOn);
    waited.map_or_else(Failure::number, |()| 0)
}
