//! `read` and `write`. The kernel moves bytes between a pipe or a file and the Worker's stage, and this moves them between the
//! stage and the program. A long call has several steps. How far it has come is on the program's own stack, which the engine
//! puts aside with everything else while the program waits.
//!
//! What a call has moved stays so. So when a step cannot go on, a call that has moved something ends with that.
use crate::program::{Cursor, holds, total, write};
use crate::*;
use abi::Reply;
use abi::layout::{area, kernel as limits, step, wire};

mod kernel {
    use abi::{Answer, Reply};
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub fn write(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply;
        pub fn file_over(caller: u32);
        pub fn let_go(caller: u32) -> Answer;
    }
}
/// The imports as they were. Each has the name of the export that stands in for it.
mod slow {
    #[link(wasm_import_module = "slow")]
    unsafe extern "C" {
        #[link_name = "wasi_snapshot_preview1.fd_read"]
        pub fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> i32;
        #[link_name = "wasi_snapshot_preview1.fd_write"]
        pub fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> i32;
    }
}

/// A read of a file asks the disk this often. More means that its pages push each other out of memory.
const MOST_LOADS: u32 = 32;
/// Moving so many bytes counts as one call more.
const BYTES_PER_CALL_BITS: u32 = 14;
const PIPE_BUF: u32 = limits::PIPE_BUF as u32;

#[inline(always)]
fn spend(bytes: u32) {
    set_budget(budget() - (bytes >> BYTES_PER_CALL_BITS) as i32);
}
/// What a step says about itself, when the call has moved `done` of `total` bytes.
#[inline(always)]
fn how(done: u32, total: u32) -> u32 {
    let later = if done > 0 { step::LATER } else { 0 };
    let more = if total > area::STAGE_BYTES {
        step::MORE
    } else {
        0
    };
    let whole = if total <= PIPE_BUF { step::WHOLE } else { 0 };
    later | more | whole
}
/// How a call ended: the errno, 0 or `NOT_HERE`, above how many bytes it has moved.
#[derive(Clone, Copy)]
struct Moved(Reply);
impl Moved {
    #[inline(always)]
    fn with(done: u32, answer: Answer) -> Moved {
        Moved(Reply::with(answer, done))
    }
}
/// A call of several steps kept its open file.
#[inline(always)]
unsafe fn let_go(total: u32) {
    if total <= area::STAGE_BYTES {
        return;
    }
    if once_free!(kernel::let_go(caller())) == Answer::NOT_HERE {
        host::let_go();
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_read")]
pub unsafe extern "C" fn fd_read(fd: i32, pieces: u32, count: u32, out: u32) -> i32 {
    let total = if has_turns(0) && holds(out, 4) {
        total(pieces, count).unwrap_or(0)
    } else {
        0
    };
    // With nothing to read there is still a descriptor to look at.
    let moved = if total > 0 {
        read_pieces(fd, pieces, count, total)
    } else {
        Moved::with(0, Answer::NOT_HERE)
    };
    let (done, end) = (moved.0.value(), moved.0.answer());
    if done == 0 && end == Answer::NOT_HERE {
        missed(Call::Read, 0, 0);
        return slow::fd_read(fd, pieces, count, out);
    }
    if done == 0 && end != Answer::DONE {
        return answer(Call::Read, errno_of(end), 0);
    }
    write(out, done);
    spend(done);
    answer(Call::Read, wire::SUCCESS, 0)
}
#[inline(always)]
unsafe fn read_pieces(fd: i32, pieces: u32, count: u32, total: u32) -> Moved {
    let mut cursor = Cursor::new(pieces, count);
    let mut done = 0;
    let mut loads = 0;
    let end = loop {
        let wanted = total - done;
        let reply = kernel::read(caller(), fd, wanted, how(done, total));
        let answer = reply.answer();
        if answer == Answer::BUSY {
            host::wait_for_lock();
            continue;
        }
        if answer == Answer::NOT_YET || answer == Answer::FROM_DISK {
            loads += (answer == Answer::FROM_DISK) as u32;
            let errno = if loads > MOST_LOADS {
                break Answer::NOT_HERE;
            } else {
                wait(done, reply.value())
            };
            if errno != 0 {
                break Answer::error(errno);
            }
            continue;
        }
        if answer != Answer::DONE {
            break answer;
        }
        let came = reply.value();
        let placed = cursor.scatter(came);
        done += placed;
        if placed < came {
            // Another thread has changed the list. What had no place is lost, and the call says so if nothing had one.
            break Answer::error(wire::EFAULT);
        }
        if came < wanted.min(area::STAGE_BYTES) || done == total {
            break Answer::DONE;
        }
    };
    if loads > 0 {
        kernel::file_over(caller());
    }
    let_go(total);
    Moved::with(done, end)
}
#[inline(always)]
unsafe fn wait(done: u32, seen: u32) -> i32 {
    if done > 0 {
        host::wait_for_rest(seen)
    } else {
        host::wait(seen)
    }
}

#[unsafe(export_name = "wasi_snapshot_preview1.fd_write")]
pub unsafe extern "C" fn fd_write(fd: i32, pieces: u32, count: u32, out: u32) -> i32 {
    let total = if has_turns(0) && holds(out, 4) {
        total(pieces, count).unwrap_or(0)
    } else {
        0
    };
    let moved = if total > 0 {
        write_pieces(fd, pieces, count, total)
    } else {
        Moved::with(0, Answer::NOT_HERE)
    };
    let (done, end) = (moved.0.value(), moved.0.answer());
    if end == Answer::NOT_HERE {
        missed(Call::Write, 0, 0);
        // TypeScript goes on behind what is out already, in the same open file.
        if done > 0 {
            host::progress(done, fd);
        }
        return slow::fd_write(fd, pieces, count, out);
    }
    if done == 0 {
        return answer(Call::Write, errno_of(end), 0);
    }
    write(out, done);
    spend(done);
    answer(Call::Write, wire::SUCCESS, 0)
}
/// A write goes on until everything is out. Up to `PIPE_BUF` bytes go out together, however many pieces they are in.
#[inline(always)]
unsafe fn write_pieces(fd: i32, pieces: u32, count: u32, total: u32) -> Moved {
    let mut cursor = Cursor::new(pieces, count);
    let mut done = 0;
    let end = loop {
        // Others use the stage while this one waits, so the bytes go there each time.
        let mut ahead = cursor;
        let staged = ahead.gather((total - done).min(area::STAGE_BYTES));
        if staged == 0 {
            break if done == 0 {
                Answer::NOT_HERE
            } else {
                Answer::DONE
            };
        }
        let reply = kernel::write(caller(), fd, staged, how(done, total));
        let answer = reply.answer();
        if answer == Answer::BUSY {
            host::wait_for_lock();
            continue;
        }
        if answer == Answer::NOT_YET {
            let errno = wait(done, reply.value());
            if errno != 0 {
                break Answer::error(errno);
            }
            continue;
        }
        if answer == Answer::error(wire::EPIPE) {
            // The handler makes calls of its own, and it may jump away.
            let_go(total);
            break Answer::error(host::broken_pipe());
        }
        if answer != Answer::DONE {
            break answer;
        }
        let gone = reply.value();
        if gone == staged {
            cursor = ahead;
        } else {
            cursor.skip(gone);
        }
        done += gone;
        if done == total {
            break Answer::DONE;
        }
    };
    let goes_on = done > 0 && end == Answer::NOT_HERE;
    if !goes_on {
        let_go(total);
    }
    Moved::with(done, end)
}
