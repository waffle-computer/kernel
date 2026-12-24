//! `read` and `write`. The kernel moves bytes between a pipe or a file and the Worker's stage, and this moves them between the
//! stage and the program. A long call has several steps. How far it has come is on the program's own stack, which the engine
//! puts aside with everything else while the program waits.
//!
//! What a call has moved stays so. So when a step fails, a call that has moved something ends with that. When the program has had
//! its turn in the middle of a call, or a step is not for this module, the import that was there before goes on behind what is
//! moved already. It looks at the clock and lets others have theirs.
use crate::program::{Pieces, Span};
use crate::turns::{Call, caller, finish, missed, spend, turns, turns_after};
use crate::{Here, errno_of, host, once_free};
use abi::layout::{Errno, area, kernel as limits, step, wire};
use abi::{Failure, RefusalOf, Seen, StopOf};

mod kernel {
    use abi::{Answer, Reply};
    // SAFETY: the kernel's module offers functions with these types. They take numbers.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub safe fn write(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub safe fn file_over(caller: u32);
        pub safe fn left_at(caller: u32) -> f64;
        pub safe fn go_on_from(caller: u32, position: f64);
        pub safe fn let_go(caller: u32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    // SAFETY: the program was made for these types. The host looks at every address.
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_read"]
        pub safe fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_write"]
        pub safe fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> i32;
    }
}

/// The longest read that is over after one step, whatever that brings.
const READ_AT_ONCE: u32 = area::STAGE_BYTES;
/// The same for a write. A longer one goes out in parts when a pipe has too little room, even if it fits onto the stage.
const WRITE_AT_ONCE: u32 = limits::PIPE_BUF as u32;

/// What a step says about itself, when the call has moved `done` bytes. `is_long` says that the call can take several steps.
#[inline(always)]
fn how(done: u32, is_long: bool) -> u32 {
    let later = if done > 0 { step::LATER } else { 0 };
    let length = if is_long { step::MORE } else { step::WHOLE };
    later | length
}
/// How a call ended, and how many bytes it has moved by then.
struct Moved {
    bytes: u32,
    end: Here<()>,
}
impl Moved {
    /// The call is over, unless the import that was there before goes on with it. That needs the open file still.
    #[inline(always)]
    fn settled(self, is_long: bool) -> Moved {
        let goes_on = self.bytes > 0 && self.end.is_none();
        if !goes_on {
            let_go(is_long);
        }
        self
    }
}
/// A call of several steps kept its open file.
#[inline(always)]
fn let_go(is_long: bool) {
    if is_long && once_free(|| kernel::let_go(caller())).is_none() {
        host::let_go();
    }
}
/// Waits until the step can be made again. A call that has done a part ends with that when a handler has run.
#[inline(always)]
fn wait(done: u32, seen: Seen) -> Result<(), Failure> {
    if done > 0 {
        host::wait_for_rest(seen)
    } else {
        host::wait(seen)
    }
}
/// Waits for the disk. Meanwhile other programs of this Worker run, and their reads leave the position of another file where a
/// later step of this one looks for its own.
#[inline(always)]
fn wait_for_disk(done: u32, seen: Seen) -> Result<(), Failure> {
    let position = kernel::left_at(caller());
    let waited = wait(done, seen);
    kernel::go_on_from(caller(), position);
    waited
}
/// The import that was there before goes on behind what is moved already, in the same open file.
#[inline(always)]
fn hand_over(call: Call, fd: i32, bytes: u32) {
    if bytes > 0 {
        host::progress(bytes, fd);
        spend(bytes);
    }
    missed(call, 0, 0);
}
/// Tells the program how many bytes were moved.
#[inline(always)]
fn finish_with(call: Call, out: Span, bytes: u32) -> i32 {
    out.put_word::<0>(bytes);
    spend(bytes);
    finish(call, 0, wire::SUCCESS)
}
/// Where the count goes, the list and how much is in it. With nothing to move there is still a descriptor to look at, so that is
/// for the import that was there before.
#[inline(always)]
fn begin(pieces: u32, count: u32, out: u32) -> Option<(Span, Pieces, u32)> {
    turns(0)?;
    let out = Span::of(out, size_of::<u32>() as u32)?;
    let (pieces, total) = Pieces::of(pieces, count)?;
    if total > 0 {
        Some((out, pieces, total))
    } else {
        None
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_read")]
pub extern "C" fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> i32 {
    if let Some((out, pieces, total)) = begin(pieces, count, out) {
        let moved = read_pieces(fd, pieces, total);
        match moved.end {
            None => hand_over(Call::Read, fd, moved.bytes),
            Some(Err(failure)) if moved.bytes == 0 => {
                return finish(Call::Read, 0, failure.number());
            }
            Some(_) => return finish_with(Call::Read, out, moved.bytes),
        }
    } else {
        missed(Call::Read, 0, 0);
    }
    slow::fd_read(fd, pieces, count, out)
}
#[inline(always)]
fn read_pieces(fd: i32, mut pieces: Pieces, total: u32) -> Moved {
    /// A read of a file asks the disk this often. More means that its pages push each other out of memory.
    const MOST_LOADS: u32 = 32;
    let is_long = total > READ_AT_ONCE;
    let mut done = 0;
    let mut loads = 0;
    let end = loop {
        let wanted = total - done;
        let waited = match kernel::read(caller(), fd, wanted, how(done, is_long)).result() {
            Ok(came) => {
                let placed = pieces.scatter(came);
                done += placed;
                if placed < came {
                    // Another thread has changed the list. What had no place is lost, and the call says so if nothing had one.
                    break Some(Err(Errno::EFAULT.into()));
                }
                if came < wanted.min(area::STAGE_BYTES) || done == total {
                    break Some(Ok(()));
                }
                if turns_after(done).is_none() {
                    break None;
                }
                Ok(())
            }
            Err(StopOf::NotYet(seen)) => wait(done, seen),
            Err(StopOf::FromDisk(_)) if loads == MOST_LOADS => break None,
            Err(StopOf::FromDisk(seen)) => {
                loads += 1;
                wait_for_disk(done, seen)
            }
            Err(StopOf::Refused(RefusalOf::Busy)) => {
                host::wait_for_lock();
                Ok(())
            }
            Err(StopOf::Refused(RefusalOf::NotHere)) => break None,
            Err(StopOf::Refused(RefusalOf::Errno(failure))) => Err(failure),
        };
        if waited.is_err() {
            break Some(waited);
        }
    };
    if loads > 0 {
        kernel::file_over(caller());
    }
    Moved { bytes: done, end }.settled(is_long)
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_write")]
pub extern "C" fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> i32 {
    if let Some((out, pieces, total)) = begin(pieces, count, out) {
        let moved = write_pieces(fd, pieces, total);
        match moved.end {
            None => hand_over(Call::Write, fd, moved.bytes),
            Some(end) if moved.bytes == 0 => return finish(Call::Write, 0, errno_of(end)),
            Some(_) => return finish_with(Call::Write, out, moved.bytes),
        }
    } else {
        missed(Call::Write, 0, 0);
    }
    slow::fd_write(fd, pieces, count, out)
}
/// A write goes on until everything is out. Up to `PIPE_BUF` bytes go out together, however many pieces they are in.
#[inline(always)]
fn write_pieces(fd: i32, mut pieces: Pieces, total: u32) -> Moved {
    let is_long = total > WRITE_AT_ONCE;
    let mut done = 0;
    let end = loop {
        // Others use the stage while this one waits, so the bytes go there each time.
        let mut ahead = pieces;
        let staged = ahead.gather((total - done).min(area::STAGE_BYTES));
        if staged == 0 {
            break if done == 0 { None } else { Some(Ok(())) };
        }
        let waited = match kernel::write(caller(), fd, staged, how(done, is_long)).result() {
            Ok(gone) => {
                if gone == staged {
                    pieces = ahead;
                } else {
                    pieces.skip(gone);
                }
                done += gone;
                if done == total {
                    break Some(Ok(()));
                }
                if turns_after(done).is_none() {
                    break None;
                }
                Ok(())
            }
            Err(StopOf::NotYet(seen) | StopOf::FromDisk(seen)) => wait(done, seen),
            Err(StopOf::Refused(RefusalOf::Busy)) => {
                host::wait_for_lock();
                Ok(())
            }
            Err(StopOf::Refused(RefusalOf::NotHere)) => break None,
            Err(StopOf::Refused(RefusalOf::Errno(failure))) if failure.is(Errno::EPIPE) => {
                // The handler makes calls of its own, and it may jump away.
                let_go(is_long);
                break Some(host::broken_pipe());
            }
            Err(StopOf::Refused(RefusalOf::Errno(failure))) => Err(failure),
        };
        if waited.is_err() {
            break Some(waited);
        }
    };
    Moved { bytes: done, end }.settled(is_long)
}
