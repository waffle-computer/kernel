//! What only the page can bring: names, as those of a system whose files come over the network, and the contents of files. A walk that
//! misses a name in such a directory answers [`Refusal::FromPage`], and so does a call that needs contents which are elsewhere. Then the
//! part beside the program has [`ask`] send the page a question, waits, and makes the call again. By then it is there, or [`missed`] and
//! [`contents`] find the errno that the page has answered.
//!
//! The contents of a file can also be a program of the system image. All Workers have that, so nobody asks the page for one: who reads
//! the file reads the program where it is, and who changes it has [`crate::fills`] copy it into the store first.
//!
//! The question and its answer are in a row that each thread has for that. JavaScript writes the question, because a signal handler
//! can ask something too while the call that it interrupted still waits, and only JavaScript knows when handlers begin and end.
use crate::calls::begin;
use crate::disk::answer_over;
use crate::waits::wait_alone;
use abi::layout::{Errno, FileType, Wants, store, wanted};
use abi::{LongAnswer, Numbered, Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::host;
use ground::ids::{EntryId, InodeId, Owner, ProgramId};
use ground::lock;
use ground::packed::Packed;
use ground::tables::area::Area;
use ground::tables::store::{Ask, Inode};
use ground::word::Named;

const NOTHING: i32 = 0;
/// The page has brought something, so the thread looks once more.
const LOOK_AGAIN: i32 = -(Errno::EAGAIN as i32);

/// The name `text`, with this hash, is missing in a directory whose names the page may bring.
#[inline(never)]
pub fn missed(area: &Area, directory: InodeId, text: &Bytes, hash: u32) -> Refusal {
    let file = identity(directory.row());
    if let Some(errno) = answer_to(area, file, hash) {
        return errno.into();
    }
    let wanted = area.wanted();
    wanted.what().put(Wants::Name);
    wanted.of().put(Some(directory));
    wanted.file().put(file);
    wanted.hash().put(hash);
    wanted.text().put(text.place());
    wanted.length().put(text.len());
    Refusal::FromPage
}
/// Somebody wants the contents of a file that are elsewhere, as `what` says. The program that has them, when they need not be in the store
/// and an earlier try of this call has found it. Under the lock.
#[inline(never)]
pub fn contents(area: &Area, inode: InodeId, what: Wants) -> Packed<Result<ProgramId, Refusal>> {
    Packed::new(find_contents(area, inode, what))
}
#[inline(always)]
fn find_contents(area: &Area, inode: InodeId, what: Wants) -> Result<ProgramId, Refusal> {
    let file = identity(inode.row());
    let source = source_of(inode)
        .unwrap_or_else(|| ground::broken(ground::Place::InodeWithoutSource, inode.number()));
    let wanted = area.wanted();
    // Nobody changes the image. So whoever has looked for these bytes there knows what they are.
    let is_known = wanted.what().get() == Some(Wants::ToRead)
        && wanted.file().get() == file
        && is_same(wanted.source(), source);
    let program = wanted.program().get().filter(|_| is_known);
    if what == Wants::ToRead
        && let Some(program) = program
    {
        return Ok(program);
    }
    let hash = source.word(0);
    if let Some(errno) = answer_to(area, file, hash) {
        return Err(errno.into());
    }
    wanted.what().put(what);
    wanted.of().put(Some(inode));
    wanted.file().put(file);
    wanted.hash().put(hash);
    wanted.source().take(source);
    wanted.program().put(None);
    Err(Refusal::FromPage)
}
/// What stands for the contents of a file while these are elsewhere.
#[inline(always)]
pub fn source_of(inode: InodeId) -> Option<&'static Bytes> {
    const BYTES: u32 = wanted::WORDS - wanted::SOURCE;
    let row = inode.row();
    if !row.mode().get().is(FileType::File) {
        return None;
    }
    let source = EntryId::from_word(row.aux().get())?;
    Some(source.piece().bytes().part(0, BYTES))
}
#[inline(always)]
pub fn is_same(one: &Bytes, other: &Bytes) -> bool {
    const WORD: u32 = size_of::<u32>() as u32;
    (0..one.len() / WORD).all(|word| one.word(word * WORD) == other.word(word * WORD))
}
/// Why the page doesn't bring this, if it has said so already.
#[inline(always)]
fn answer_to(area: &Area, file: i32, hash: u32) -> Option<Errno> {
    let row: &Ask = area.asker().get()?.ask();
    let state = row.state().load();
    if state >= NOTHING || !row.what().is(file) || !row.name().is(hash) {
        return None;
    }
    // One that isn't known here can only be from somebody who ends the program badly.
    Some(Errno::from_number(state.wrapping_neg()).unwrap_or(Errno::EIO))
}
/// A number that stands for a file as long as it exists, whatever row it has. Volumes in memory count for themselves.
#[inline(always)]
pub fn identity(row: &Inode) -> i32 {
    let file = row.file().get() & !store::ON_DISK;
    if row.volume().is(store::FIRST_VOLUME) {
        file
    } else {
        -file
    }
}

/// After the answer `FROM_PAGE` this asks for what was missing. Then the call waits for what this answers, and is made again whatever wakes
/// it. It is made again at once when there is an answer already. Contents that a program of the system image has are there at once, unless
/// they have to be in the store: then the answer is the number of the program and one, and `fills` copies it.
#[unsafe(no_mangle)]
pub extern "C" fn ask(caller: u32) -> Reply {
    let (me, outside) = begin(caller);
    let area = me.area();
    let wanted = area.wanted();
    if wanted.what().get() != Some(Wants::Name)
        && let Some(program) = host::program_of(&outside, wanted.source())
    {
        wanted.program().put(Some(program));
        let has_to_fill = wanted.what().get() == Some(Wants::ToChange);
        let program = if has_to_fill { program.word() } else { 0 };
        return Ok::<_, Stop>(program as u32).into();
    }
    // Before the question, because an answer that comes after this moves the wake word. Then the wait is over at once.
    let seen = wait_alone(me.slot);
    let has_to_wait = host::ask(&outside, me.slot, wanted);
    // While it waits, other programs run in this Worker, for whom the answer is not. So a call that has waited comes here again.
    area.asker().put((!has_to_wait).then_some(me.slot));
    // The page can take long, and nobody else may have to wait for the thread's turn meanwhile.
    if has_to_wait && me.worker != Owner::PAGE {
        answer_over(me.slot);
    }
    if has_to_wait {
        Err(Stop::NotYet(seen))
    } else {
        Ok(0)
    }
    .into()
}
/// The number of the file that was asked for, and above that its row. Whoever fills it says them in each step, because others ask for
/// something while it waits for room.
#[unsafe(no_mangle)]
pub extern "C" fn asked_file(caller: u32) -> LongAnswer {
    let (me, _) = begin(caller);
    let wanted = me.area().wanted();
    let row = wanted.of().get().map_or(0, InodeId::word);
    Ok::<_, Refusal>((row as u64) << u32::BITS | wanted.file().get() as u32 as u64).into()
}
/// The call that has asked is over, whatever ended it. The next one asks anew.
#[unsafe(no_mangle)]
pub extern "C" fn asked_over(caller: u32) {
    let (me, outside) = begin(caller);
    me.area().asker().put(None);
    host::asked_over(&outside, me.slot);
}

// For the page

/// The page's answer to question `number` of the caller: 0 when the name is there now, or an errno below that. Whether that question
/// is in the row, and not one of a handler.
#[unsafe(no_mangle)]
pub extern "C" fn answer(caller: u32, number: i32, errno: i32) -> bool {
    let (me, mut outside) = begin(caller);
    let answer = if errno == 0 { LOOK_AGAIN } else { errno };
    let is_heard = me.slot.ask().state().without_lock().replace(number, answer);
    if is_heard {
        lock::wake_one(&mut outside, me.worker, me.slot);
    }
    is_heard
}
