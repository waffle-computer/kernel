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
    #[inline(always)]
    fn of(begin: impl Fn() -> Answer) -> Result<Admission, Failure> {
        Starts::at(NONE)
            .find(|_, _| begin().result().map(Admission::take))
            .unwrap_or(Err(Errno::EIO.into()))
    }

    /// The same for a first mapping whose size the guest only asks for. A lost member of its group may still store into the memory,
    /// so the call waits until nobody can. It has nothing in hand meanwhile and begins anew after each wait. An attach has a place
    /// from an older answer, so the guest hears `EAGAIN` and asks for the size again.
    #[inline(always)]
    fn after_the_lost(begin: impl Fn() -> Answer) -> Result<Admission, Failure> {
        loop {
            match Admission::of(&begin) {
                Err(failure) if failure.is(Errno::EAGAIN) => {}
                over => return over,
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

impl Change {
    #[inline(always)]
    fn finish(self, commit: bool) -> Result<u32, Failure> {
        loop {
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

    #[inline(always)]
    fn run(self, bytes: u32) -> Result<u32, Failure> {
        let work = match self.op {
            Operation::Map | Operation::Remap | Operation::Protect => Work::Prepare,
            Operation::Sync => Work::Sync,
            Operation::Unmap => Work::Exchange,
        };
        let status = mapping_work(caller(), work, self.first, bytes, self.prot);
        let answer = Failure::from_wait(status).and_then(|()| self.finish(true));
        if answer.is_err() {
            self.finish(false)?;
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
        let begin = || {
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
        };
        let admission = if operation == Operation::Map && capacity == 0 {
            Admission::after_the_lost(begin)
        } else {
            Admission::of(begin)
        }?;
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
