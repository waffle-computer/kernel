//! Reading a file of `/proc`, and giving a process another name.
use super::{Subject, shapes, text};
use crate::calls::{Caller, begin};
use crate::commands::{Name, rename};
use crate::held::{Step, keep, opened};
use crate::pipes::{free_block, new_block};
use abi::layout::{Errno, FileKind, ProcEntry};
use abi::{Refusal, Reply, Stop};
use ground::host;
use ground::ids::{BlockId, FileId, Node, ProcId};
use ground::lock::{self, Locked, Outside};
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::{BlockOwner, File, KeptText};
use ground::tables::store::Handle;
use ground::text::Text;

/// What the open file of a call is about.
#[inline(always)]
fn subject_of(
    file: FileId,
    may: impl FnOnce(&File) -> bool,
) -> Result<(&'static Handle, Subject), Refusal> {
    let row = file.row();
    if !row.kind().is(FileKind::Computed) || !may(row) {
        return Err(Refusal::NotHere);
    }
    let handle = row.handle().get().ok_or(Refusal::NotHere)?.row();
    let Some(Node::Computed(node)) = handle.node().get() else {
        return Err(Refusal::NotHere);
    };
    let subject = Subject::of(node).ok_or(Refusal::NotHere)?;
    Ok((handle, subject))
}

/// For `read`: from the position of the open file on, which moves.
pub const AT_POSITION: f64 = -1.0;
/// Up to `bytes` onto the stage, from `place` on. A function of its own, so that `read` stays small, and one for both calls, so that
/// it needs no memory.
#[inline(never)]
pub fn read(caller: u32, fd: i32, place: f64, bytes: u32, step: Step) -> Reply {
    let (me, mut outside) = begin(caller);
    read_text(&mut outside, me, fd, place, bytes, step).into()
}
#[inline(always)]
fn read_text(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    place: f64,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    host::measure(outside, me.thread.home().get());
    let now = host::moment(outside);
    lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let (handle, subject) = subject_of(file, |row| row.flags().get().may_read())?;
        let moves = place == AT_POSITION;
        let place = if moves {
            handle.position().get()
        } else {
            place
        };
        let from = place as u32;
        let count = match kept_text(file.row(), handle, from) {
            KeptText::Nothing => {
                let all = Text::begin(me.worker);
                contents(locked, subject, all, now)?;
                first_part(locked, me, file, from, bytes)?
            }
            KeptText::Over => 0,
            KeptText::In(block) => next_part(locked, me, file, block, from, bytes),
        };
        if count > 0 {
            keep(locked, me, file, step);
            if moves {
                locked.set(handle.position(), (from + count) as f64);
            }
        }
        Ok(count)
    })
}

// A text that is read in pieces
//
// Each piece has to be of the same text. So a read that leaves a rest puts all of it into a block, which belongs to the open
// file. It is made anew for whoever reads from the start or from anywhere but the end of the last piece, as on Linux.

const LENGTH_BYTES: u32 = size_of::<u32>() as u32;

/// What a read from `from` on goes on with.
#[inline(always)]
fn kept_text(row: &File, handle: &Handle, from: u32) -> KeptText {
    if from == 0 || !handle.text_at().is(from) {
        return KeptText::Nothing;
    }
    row.text().get()
}
/// Leaves up to `bytes` of a new text on the stage, from `from` on, and keeps it when that is not the last of it.
#[inline(always)]
fn first_part(
    locked: Locked,
    me: Caller,
    file: FileId,
    from: u32,
    bytes: u32,
) -> Result<u32, Refusal> {
    let size = Text::of(me.worker).bytes();
    if size > STAGE_BYTES {
        return Err(Refusal::NotHere);
    }
    let from = from.min(size);
    let count = (size - from).min(bytes);
    let stage = me.area().stage();
    let kept = if from + count < size {
        let block = new_block(locked, BlockOwner::from(file)).ok_or(Errno::ENOMEM)?;
        block.bytes().put_word(0, size);
        block
            .bytes()
            .part(LENGTH_BYTES, size)
            .take(stage.part(0, size));
        KeptText::In(block)
    } else {
        KeptText::Over
    };
    stage.take(stage.part(from, count));
    went_to(locked, file, kept, from + count);
    Ok(count)
}
/// The same with the rest of one that is kept.
#[inline(always)]
fn next_part(
    locked: Locked,
    me: Caller,
    file: FileId,
    block: BlockId,
    from: u32,
    bytes: u32,
) -> u32 {
    let all = block.bytes();
    let left = all.word(0).saturating_sub(from);
    let count = left.min(bytes).min(STAGE_BYTES);
    me.area().stage().take(all.part(LENGTH_BYTES + from, count));
    let kept = if count < left {
        KeptText::In(block)
    } else {
        KeptText::Over
    };
    went_to(locked, file, kept, from + count);
    count
}
/// The open file has this text now, read up to `end`.
#[inline(always)]
fn went_to(locked: Locked, file: FileId, kept: KeptText, end: u32) {
    let row = file.row();
    let before = row.text().get();
    if before != kept {
        if let KeptText::In(block) = before {
            free_block(locked, block);
        }
        locked.set(row.text(), kept);
    }
    if let Some(handle) = row.handle().get() {
        locked.set(handle.row().text_at(), end);
    }
}

/// Writes what a file says. One that was open when its process ended may have nothing to say any more.
#[inline(always)]
fn contents(
    locked: Locked,
    subject: Subject,
    all: Text,
    now: abi::times::Moment,
) -> Result<(), Errno> {
    if subject.is_about_machine() {
        text::say_machine(locked, all, subject.entry(), now.0);
        return Ok(());
    }
    let row = subject.row(locked.quiet()).ok_or(Errno::ESRCH)?;
    if subject.is_left(row.row().home().get()) {
        text::say_process(locked.quiet(), all, subject.entry(), row);
    }
    Ok(())
}

/// Whether somebody can look for its end, which is at 0 then, because no file of `/proc` says how long it is.
#[inline(never)]
pub fn has_end(file: ProcId) -> bool {
    Subject::of(file).is_some_and(|subject| shapes::has_end(subject.entry()))
}

/// Only the name of a thread can be written, by any thread of its process. It is the start of what is on the stage.
#[inline(never)]
pub fn write(caller: u32, fd: i32, bytes: u32, step: Step) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        write_name(locked, me, fd, bytes, step)
    })
    .into()
}
#[inline(always)]
fn write_name(locked: Locked, me: Caller, fd: i32, bytes: u32, step: Step) -> Result<u32, Stop> {
    let file = opened(me, fd, step)?;
    let (_, subject) = subject_of(file, |row| row.flags().get().may_write())?;
    if subject.entry() == ProcEntry::PidMax {
        return write_most(me, bytes);
    }
    let named = subject.row(locked.quiet()).ok_or(Errno::ESRCH)?;
    if !named.row().home().is(me.thread.home().get()) {
        return Err(Errno::EINVAL.into());
    }
    keep(locked, me, file, step);
    if !step.is_later() {
        rename(locked, named, name_on_stage(me, bytes));
    }
    Ok(bytes)
}
/// How far the numbers of processes go can't change here. So only the number that is there can be written.
#[inline(always)]
fn write_most(me: Caller, bytes: u32) -> Result<u32, Stop> {
    let given = number_in(me.area().staged(0).long(0), bytes);
    if given != Some(ProcId::PIDS) {
        return Err(Errno::EINVAL.into());
    }
    Ok(bytes)
}
/// The number that the first `bytes` of these say. A line may end behind it.
#[inline(always)]
fn number_in(long: u64, bytes: u32) -> Option<u32> {
    const TEN: u32 = 10;
    if bytes == 0 || bytes > u64::BITS / u8::BITS {
        return None;
    }
    let mut number = 0;
    for place in 0..bytes {
        let byte = (long >> (place * u8::BITS)) as u8;
        let digit = byte.wrapping_sub(b'0') as u32;
        if digit < TEN {
            number = number * TEN + digit;
        } else if byte != b'\n' || place == 0 || place + 1 < bytes {
            return None;
        }
    }
    Some(number)
}
/// The first bytes of what somebody writes, up to a zero.
#[inline(always)]
fn name_on_stage(me: Caller, bytes: u32) -> Name {
    const LONG: u32 = u64::BITS / u8::BITS;
    let stage = me.area().staged(0);
    let first = up_to_zero(stage.long(0), bytes);
    if first >> (u64::BITS - u8::BITS) == 0 {
        return Name::cut(first, 0);
    }
    Name::cut(first, up_to_zero(stage.long(LONG), bytes - LONG))
}
/// The first `bytes` of these, and zeros from the first zero on.
#[inline(always)]
fn up_to_zero(long: u64, bytes: u32) -> u64 {
    let mut kept = 0;
    let mut shift = 0;
    while shift < u64::BITS && shift / u8::BITS < bytes {
        let byte = long >> shift & u8::MAX as u64;
        if byte == 0 {
            break;
        }
        kept |= byte << shift;
        shift += u8::BITS;
    }
    kept
}
