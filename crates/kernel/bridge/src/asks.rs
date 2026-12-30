//! Names and contents of files that only the page can bring. The kernel says that a call has missed some. Then the call asks the page,
//! waits, and is made again, see [`Starts`](crate::starts::Starts). A program of the system image that somebody changes is copied into its
//! file instead.
use crate::turns::caller;
use crate::waits::Handled;
use crate::{again, disk, host};
use abi::layout::Errno;
use abi::{Failure, RefusalOf, StopOf};

mod kernel {
    use abi::{Answer, LongAnswer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn ask(caller: u32) -> Reply;
        pub safe fn asked_over(caller: u32);
        pub safe fn asked_file(caller: u32) -> LongAnswer;
        pub safe fn take_to_fill(
            caller: u32,
            row: i32,
            file: i32,
            program: i32,
            first: u32,
        ) -> Answer;
        pub safe fn fill(caller: u32, row: i32, file: i32, program: i32, first: u32) -> Answer;
    }
}

/// Asks the page and waits until something has woken the program. 0 to make the call again, or the errno that ends it. `is_again`
/// says that this call has waited for the page before.
#[inline(always)]
pub fn errno_of_asking(is_again: bool) -> i32 {
    // The next try would ask once more, and the page would begin anew with what it was asked for.
    if again::hands_on(0) {
        return Errno::EINTR as i32;
    }
    let seen = match kernel::ask(caller()).result() {
        Err(StopOf::NotYet(seen)) => seen,
        Ok(program) if program > 0 => return errno_of_filling(program as i32),
        _ => return 0,
    };
    let waited = host::wait(seen, f64::INFINITY, false, is_again, Handled::GoesOn);
    waited.map_or_else(Failure::number, |()| 0)
}
/// Copies this program of the system image into the file that the call has asked for. 0 when the file has its contents then, or when
/// it is another one by now.
#[inline(never)]
fn errno_of_filling(program: i32) -> i32 {
    let Ok(asked) = kernel::asked_file(caller()).result() else {
        return Errno::EIO as i32;
    };
    let (row, file) = ((asked >> u32::BITS) as i32, asked as i32);
    let (mut first, mut asked_disk) = (0, 0);
    loop {
        match fill_step(row, file, program, first) {
            Ok(0) => return 0,
            Ok(next) => (first, asked_disk) = (next, 0),
            // Replacement discarded the earlier pages. Look up what this call needs again.
            Err(RefusalOf::Errno(failure)) if failure.is(Errno::EAGAIN) => return 0,
            Err(RefusalOf::Errno(failure)) => return failure.number(),
            Err(RefusalOf::Busy) => host::wait_for_lock(),
            Err(RefusalOf::Needs) => {
                let errno = disk::errno_of_bringing(asked_disk);
                if errno != 0 {
                    return errno;
                }
                asked_disk += 1;
            }
            Err(RefusalOf::NotHere | RefusalOf::Outside | RefusalOf::FromPage) => {
                return Errno::EIO as i32;
            }
        }
    }
}
/// The page where the next step begins, or 0 when there is none.
#[inline(always)]
fn fill_step(row: i32, file: i32, program: i32, first: u32) -> Result<u32, RefusalOf<Failure>> {
    if kernel::take_to_fill(caller(), row, file, program, first).result()? == 0 {
        return Ok(0);
    }
    loop {
        match kernel::fill(caller(), row, file, program, first).result() {
            // The bytes stay in the pages meanwhile.
            Err(RefusalOf::Busy) => host::wait_for_lock(),
            filled => return filled,
        }
    }
}
/// The call that has asked is over, and what the page has told it is for no other one.
#[inline(always)]
pub fn over() {
    kernel::asked_over(caller());
}
