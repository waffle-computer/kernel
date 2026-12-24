//! Calls with a path may need a name that only the page can bring. The kernel says so, and the call waits and is made again.
use crate::turns::caller;
use crate::waits::Handled;
use crate::{Here, disk, host};
use abi::{Answer, Failure, RefusalOf, StopOf};

mod kernel {
    use abi::Reply;
    // SAFETY: the kernel's module offers functions with these types. They take a number.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn ask(caller: u32) -> Reply;
        pub safe fn asked_over(caller: u32);
    }
}

/// As [`once_free`](crate::once_free), for a call with a path.
#[inline(always)]
pub fn once_there(mut call: impl FnMut() -> Answer) -> Here<u32> {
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
                if let Err(failure) = Failure::from_wait(bring()) {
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
    }
    told
}
/// Asks the page and waits until something has woken the program. 0 to make the call again, or the errno that ends it.
#[inline(never)]
fn bring() -> i32 {
    let Err(StopOf::NotYet(seen)) = kernel::ask(caller()).result() else {
        return 0;
    };
    let waited = host::wait(seen, f64::INFINITY, false, Handled::GoesOn);
    waited.map_or_else(Failure::number, |()| 0)
}
