//! Only the bridge sees guest pointers. Capture every answer from the
//! worker's stage before another suspended caller can borrow it.
use crate::program::{Span, take_long};
use crate::starts::Starts;
use crate::turns::{Call, Done, caller, finish, turns};
use crate::waits::{Handled, Tries};
use crate::{errno_of, once_free};
use abi::layout::Errno;
use abi::layout::kernel::NONE;
use abi::mappings::{self, Operation, Work, result};
use abi::{Answer, Failure, Numbered, Reply};

const _: mappings::Begin = mapping_begin;
const _: mappings::Finish = mapping_finish;
const _: mappings::MappingWait = mapping_wait;
const _: mappings::MappingWork = mapping_work;

// SAFETY: the core exports these signatures. All arguments are numbers.
#[link(wasm_import_module = "kernel")]
unsafe extern "C" {
    safe fn mapping_begin(
        caller: u32,
        op: i32,
        fd: i32,
        offset: i64,
        length: u32,
        prot: u32,
        old: u32,
        old_length: u32,
        copy: u32,
        twin: u32,
        capacity: u32,
    ) -> Answer;
    safe fn mapping_finish(
        caller: u32,
        first: u32,
        previous: u32,
        op: i32,
        prot: u32,
        commit: bool,
    ) -> Answer;
    safe fn mapping_wait(caller: u32, how: u32) -> Reply;
}

// SAFETY: the host takes only kernel references and counts. It verifies
// ownership before accessing any copy and returns a WASI errno.
#[link(wasm_import_module = "host")]
unsafe extern "C" {
    safe fn mapping_work(caller: u32, work: Work, first: u32, bytes: u32, prot: u32) -> i32;
}

/// What the kernel has said about a request, in registers. Its stage is anybody's once this call waits.
struct Admission {
    first: u32,
    previous: u32,
    bytes: u32,
    bias: u32,
    base: u32,
    shadow: u32,
    released: u32,
}

impl Admission {
    #[inline(always)]
    fn take(first: u32) -> Admission {
        Admission {
            first,
            previous: take_long(result::PREVIOUS) as u32,
            bytes: take_long(result::BYTES) as u32,
            bias: take_long(result::BIAS) as u32,
            base: take_long(result::BASE) as u32,
            shadow: take_long(result::SHADOW) as u32,
            released: take_long(result::RELEASED) as u32,
        }
    }

    /// Contents that are elsewhere come into the store first, as for a call with a path. Until then the kernel has changed nothing, so
    /// each try is a new request: it looks its descriptor up again and checks what is open there by then. No path is walked, so there
    /// is no start to keep.
    ///
    /// A lost member of the program's group may still store into the memory. A first mapping that only `asks` for its size waits here
    /// until nobody can. It has nothing in hand meanwhile. An attach has a place from an older answer, so the guest hears `EAGAIN` and
    /// asks for the size again.
    #[inline(always)]
    fn of(asks: bool, begin: impl Fn() -> Answer) -> Result<Admission, Failure> {
        loop {
            let admission = Starts::at(NONE)
                .find(|_, _| begin().result().map(Admission::take))
                .unwrap_or(Err(Errno::EIO.into()));
            let is_closed = admission
                .as_ref()
                .is_err_and(|error| error.is(Errno::EAGAIN));
            if !asks || !is_closed {
                return admission;
            }
            Tries::new(Handled::Restarts)
                .until_over(|how| mapping_wait(caller(), how))
                .unwrap_or(Err(Errno::EIO.into()))?;
        }
    }
}

#[derive(Clone, Copy)]
struct Change {
    op: Operation,
    first: u32,
    previous: u32,
    prot: u32,
}

/// So many exchanges one call makes at most. A program that keeps making calls on the same file can
/// make each of them sleep, and would hold the caller and its signal handlers for as long as it goes
/// on. The first exchange has brought every store that is ordered before the call. The others only
/// shorten the time in which an unordered one is lost, so a few are enough.
const MOST_EXCHANGES: u32 = 8;

impl Change {
    #[inline(always)]
    fn work(self, work: Work, bytes: u32) -> Result<(), Failure> {
        let status = mapping_work(caller(), work, self.first, bytes, self.prot);
        Failure::from_wait(status)
    }

    /// Exchanges until that has not slept, because a sibling can store meanwhile. At most `left`
    /// times, and then goes on after one that has slept.
    #[inline(always)]
    fn exchange(self, bytes: u32, left: &mut u32) -> Result<(), Failure> {
        while *left > 0 {
            *left -= 1;
            let answer = self.work(Work::Exchange, bytes);
            if !answer.is_err_and(|error| error.is(Errno::EAGAIN)) {
                return answer;
            }
        }
        Ok(())
    }

    /// Exchanges before every try, so that no wait comes between the two. `exchanges` is for all.
    #[inline(always)]
    fn finish(self, commit: bool, bytes: u32, mut exchanges: u32) -> Result<u32, Failure> {
        loop {
            self.exchange(bytes, &mut exchanges)?;
            let result = once_free(|| {
                mapping_finish(
                    caller(),
                    self.first,
                    self.previous,
                    self.op.number(),
                    self.prot,
                    commit,
                )
            })
            .ok_or(Errno::EIO)?;
            if !result.is_err_and(|error| error.is(Errno::EAGAIN)) {
                return result;
            }
            let part = take_long(result::BYTES) as u32;
            mapping_work(caller(), Work::Wait, part, 0, 0);
        }
    }

    /// Whether the program can no longer store where it could before.
    #[inline(always)]
    fn takes_writing(self) -> bool {
        match self.op {
            Operation::Remap | Operation::Unmap => true,
            Operation::Protect => self.prot & mappings::protection::PROT_WRITE == 0,
            Operation::Map | Operation::Sync => false,
        }
    }

    #[inline(always)]
    fn run(self, bytes: u32) -> Result<u32, Failure> {
        let prepared = match self.op {
            Operation::Map | Operation::Remap | Operation::Protect => {
                self.work(Work::Prepare, bytes)
            }
            Operation::Sync => self.work(Work::Sync, bytes),
            Operation::Unmap => Ok(()),
        };
        // A sibling can store there for as long as the preparation or a try waits.
        let exchanges = if self.takes_writing() {
            MOST_EXCHANGES
        } else {
            0
        };
        let answer = prepared.and_then(|()| self.finish(true, bytes, exchanges));
        if answer.is_err() {
            self.finish(false, bytes, 0)?;
        }
        if answer.is_err() || matches!(self.op, Operation::Unmap | Operation::Remap) {
            // Retirement owns any deferred save. The guest must never retry
            // an unmap that has already released its last reference.
            mapping_work(caller(), Work::Sweep, 0, 0, 0);
        }
        answer
    }
}

#[unsafe(export_name = "runtime_fs.mmap_shared")]
pub extern "C" fn mmap_shared(
    op: i32,
    fd: i32,
    offset: i64,
    length: u32,
    prot: u32,
    old: u32,
    old_length: u32,
    copy: u32,
    twin: u32,
    capacity: u32,
    out: u32,
) -> Done {
    turns(0);
    let answer = (|| -> Result<(), Failure> {
        let operation = Operation::from_number(op).ok_or(Errno::EINVAL)?;
        let output = Span::of(out, result::OUT_BYTES).ok_or(Errno::EFAULT)?;
        if capacity != 0 {
            Span::of(copy, capacity).ok_or(Errno::EFAULT)?;
        }
        if twin != 0 {
            Span::of(twin, capacity).ok_or(Errno::EFAULT)?;
        }
        let asks = operation == Operation::Map && capacity == 0;
        let admission = Admission::of(asks, || {
            mapping_begin(
                caller(),
                op,
                fd,
                offset,
                length,
                prot,
                old,
                old_length,
                copy,
                twin,
                capacity,
            )
        })?;
        let mut released = admission.released;
        if admission.first != 0 {
            released = Change {
                op: operation,
                first: admission.first,
                previous: admission.previous,
                prot,
            }
            .run(admission.bytes)?;
        }
        output.put_word::<0>(admission.bytes);
        output.put_word::<4>(admission.bias);
        output.put_word::<8>(admission.base);
        output.put_word::<12>(admission.shadow);
        output.put_word::<16>(released);
        Ok(())
    })();
    finish(Call::MapShared, 0, errno_of(answer))
}
