//! Reading a file of `/proc`, and giving a process another name.
use super::{Subject, is_there, text};
use crate::calls::{Caller, begin};
use crate::commands::{Name, rename};
use crate::held::{Step, keep, opened};
use abi::layout::{Errno, FileKind};
use abi::{Refusal, Reply, Stop};
use ground::host;
use ground::ids::{FileId, Node};
use ground::lock::{self, Locked, Outside, Quiet};
use ground::tables::area::STAGE_BYTES;
use ground::tables::files::File;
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

/// Up to `bytes` onto the stage, from the position on, which moves. A function of its own, so that `read` stays small.
#[inline(never)]
pub fn read(caller: u32, fd: i32, bytes: u32, step: Step) -> Reply {
    let (me, mut outside) = begin(caller);
    read_text(&mut outside, me, fd, bytes, step).into()
}
#[inline(always)]
fn read_text(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Result<u32, Stop> {
    host::measure(outside, me.thread.home().get());
    let now = host::moment(outside);
    lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let (handle, subject) = subject_of(file, |row| row.flags().get().may_read())?;
        let all = Text::begin(me.worker);
        contents(locked, me, subject, all, now)?;
        let size = all.bytes();
        if size > STAGE_BYTES {
            return Err(Refusal::NotHere.into());
        }
        let from = (handle.position().get() as u32).min(size);
        let count = (size - from).min(bytes);
        if count == 0 {
            return Ok(0);
        }
        let stage = me.area().stage();
        stage.take(stage.part(from, count));
        keep(locked, me, file, step);
        locked.set(handle.position(), (from + count) as f64);
        Ok(count)
    })
}
/// Writes what a file says. One that was open when its process ended may have nothing to say any more.
#[inline(always)]
fn contents(
    locked: Locked,
    me: Caller,
    subject: Subject,
    all: Text,
    now: abi::times::Moment,
) -> Result<(), Errno> {
    if subject.is_about_machine() {
        text::say_machine(locked, all, subject.entry(), now.0);
        return Ok(());
    }
    let row = subject.row(locked.quiet()).ok_or(Errno::ESRCH)?;
    if is_there(subject, row.row().home().get()) {
        text::say_process(
            locked.quiet(),
            all,
            subject.entry(),
            row,
            me.thread.home().get(),
        );
    }
    Ok(())
}

/// Only the name of a process can be written, by itself. It is the start of what is on the stage.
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
    let own = me.thread.home().get();
    if home_of(locked.quiet(), subject)? != own {
        return Err(Errno::EINVAL.into());
    }
    keep(locked, me, file, step);
    if !step.is_later() {
        rename(locked, own, name_on_stage(me, bytes));
    }
    Ok(bytes)
}
#[inline(always)]
fn home_of(quiet: Quiet, subject: Subject) -> Result<ground::ids::Slot, Errno> {
    let row = subject.row(quiet).ok_or(Errno::ESRCH)?;
    Ok(row.row().home().get())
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
