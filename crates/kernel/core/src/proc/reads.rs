//! Reading a file of `/proc`, and giving a process another name.
use super::names::number_in;
use super::shapes::{LONG, up_to_zero};
use super::{Subject, shapes, text};
use crate::calls::{Caller, begin, changed};
use crate::clock;
use crate::commands::{Name, rename};
use crate::held::{Step, keep, opened};
use crate::pipes::{free_block, new_block};
use crate::whole_path::TextBytes;
use abi::layout::{Errno, FileKind, ProcEntry};
use abi::times::Moment;
use abi::{Answer, Refusal, Reply, Stop};
use ground::Place;
use ground::bytes::Bytes;
use ground::free::Listed;
use ground::host;
use ground::ids::{BlockId, FileId, HandleId, Node, ProcId};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::{BlockOwner, File, KeptText};
use ground::tables::store::Handle;
use ground::text::Text;
use ground::word::Named;

/// What the open file of a call is about.
#[inline(always)]
fn node_in(
    quiet: Quiet,
    file: FileId,
    may: impl FnOnce(&File) -> bool,
) -> Result<(HandleId, ProcId), Refusal> {
    let row = file.row();
    if !row.kind().is(FileKind::Computed) {
        return Err(changed(quiet, row));
    }
    if !may(row) {
        return Err(Errno::EBADF.into());
    }
    let handle = row.open_handle(quiet);
    let Node::Computed(node) = handle.open_node(quiet) else {
        ground::broken(Place::HandleWithWrongNode, handle.number());
    };
    Ok((handle, node))
}
/// Nobody has opened a file whose number means nothing.
#[inline(always)]
fn subject_in(_: Quiet, handle: HandleId, node: ProcId) -> Subject {
    Subject::of(node).unwrap_or_else(|| ground::broken(Place::InvalidProcSubject, handle.number()))
}
#[inline(always)]
fn computed_in(handle: &Handle) -> Option<ProcId> {
    match handle.node().get()? {
        Node::Computed(file) => Some(file),
        Node::Stored(_) => None,
    }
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
    let now = clock::told(outside);
    lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let (id, node) = node_in(locked.quiet(), file, |row| row.flags().get().may_read())?;
        let handle = id.row();
        let moves = place == AT_POSITION;
        let place = if moves {
            handle.position().get()
        } else {
            place
        };
        let from = place as u32;
        let count = match kept_text(file.row(), handle, from) {
            KeptText::Nothing => {
                let TextBytes(size) = text_on_stage(locked, id, node, now).unpack()?;
                first_part(locked, me, file, size, from, bytes)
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
/// Leaves up to `bytes` of the new text there on the stage, from `from` on, and keeps it when that is not the last of it.
#[inline(always)]
fn first_part(locked: Locked, me: Caller, file: FileId, size: u32, from: u32, bytes: u32) -> u32 {
    let from = from.min(size);
    let count = (size - from).min(bytes);
    let stage = me.area().stage();
    let kept = if from + count < size {
        keep_text(locked, file, stage.part(0, size))
    } else {
        KeptText::Over
    };
    stage.take(stage.part(from, count));
    went_to(locked, file, kept, from + count);
    count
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
/// For the next piece. Without a spare block nothing is kept, and that piece is of a new text.
#[inline(always)]
fn keep_text(locked: Locked, file: FileId, text: &Bytes) -> KeptText {
    let Some(block) = new_block(locked, BlockOwner::from(file)) else {
        return KeptText::Nothing;
    };
    let size = text.len();
    block.bytes().put_word(0, size);
    block.bytes().part(LENGTH_BYTES, size).take(text);
    KeptText::In(block)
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

/// All that a file of `/proc` says now, onto the stage. For the page, which opens files without a descriptor and has looked then
/// whether it may read this one. `handle` is the row of what it has open.
#[unsafe(no_mangle)]
pub extern "C" fn whole_text(caller: u32, handle: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let now = clock::told(&outside);
    lock::with(&mut outside, me.worker, |locked| {
        let handle = HandleId::from_word(handle)
            .filter(|id| id.number() < HandleId::count())
            .ok_or(Errno::EBADF)?;
        let node = computed_in(handle.row()).ok_or(Errno::EBADF)?;
        text_on_stage(locked, handle, node, now).unpack()
    })
    .into()
}
/// Writes what a file says, and answers how long that is. One that was open when its process ended may have nothing to say any
/// more.
#[inline(never)]
fn text_on_stage(
    locked: Locked,
    handle: HandleId,
    node: ProcId,
    now: Moment,
) -> Packed<Result<TextBytes, Refusal>> {
    let subject = subject_in(locked.quiet(), handle, node);
    Packed::new(new_text(locked, subject, now))
}
#[inline(always)]
fn new_text(locked: Locked, subject: Subject, now: Moment) -> Result<TextBytes, Refusal> {
    let text = Text::begin(locked.worker());
    if subject.is_about_machine() {
        text::say_machine(locked, text, subject.entry(), now.0);
    } else {
        let row = subject.row(locked.quiet()).ok_or(Errno::ESRCH)?;
        if subject.is_left(row.row().home().get()) {
            text::say_process(locked.quiet(), text, subject.entry(), row);
        }
    }
    let size = text.bytes();
    // The longest ones have a line for each processor, and no page tells of more than 16.
    if size > STAGE_BYTES {
        ground::trap();
    }
    Ok(TextBytes(size))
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
    let (handle, node) = node_in(locked.quiet(), file, |row| row.flags().get().may_write())?;
    let subject = subject_in(locked.quiet(), handle, node);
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
/// How far the numbers of processes go can't change here. So only the number that is there can be written. A line may end behind it.
#[inline(always)]
fn write_most(me: Caller, bytes: u32) -> Result<u32, Stop> {
    let given = me.area().stage().part(0, bytes);
    let has_end = bytes > 1 && given.byte(bytes - 1) == b'\n';
    let digits = given.part(0, bytes - has_end as u32);
    if number_in(digits).unpack() != Some(ProcId::PIDS) {
        return Err(Errno::EINVAL.into());
    }
    Ok(bytes)
}
/// The first bytes of what somebody writes, up to a zero.
#[inline(always)]
fn name_on_stage(me: Caller, bytes: u32) -> Name {
    let stage = me.area().staged(0);
    let first = up_to_zero(stage.long(0), bytes);
    if first >> (u64::BITS - u8::BITS) == 0 {
        return Name::cut(first, 0);
    }
    Name::cut(first, up_to_zero(stage.long(LONG), bytes - LONG))
}
