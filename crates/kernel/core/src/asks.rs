//! Names that only the page can bring, as those of a system whose files come over the network. A walk that misses one in such a
//! directory answers [`Refusal::FromPage`]. Then the part beside the program has [`ask`] send the page a question, waits, and makes
//! the call again. By then the name is there, or [`missed`] finds the errno that the page has answered.
//!
//! The question is in a row that each thread has for that, without the lock: the thread writes it, and the page answers it once. A
//! thread has one at a time. A signal handler that asks for something else meanwhile takes the row, and the call that waited before
//! asks again.
use crate::calls::{Caller, begin};
use crate::groups::is_alive;
use crate::waits::wait_alone;
use abi::layout::{Errno, store};
use abi::{Numbered, Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::host;
use ground::ids::InodeId;
use ground::lock::{self, Outside};
use ground::tables::area::{Area, Wanted};
use ground::tables::processes::Pid;
use ground::tables::store::{Ask, Inode, head};

const NOTHING: i32 = 0;

/// The name `text`, with this hash, is missing in a directory whose names the page may bring.
#[inline(never)]
pub fn missed(area: &Area, directory: InodeId, text: &Bytes, hash: u32) -> Refusal {
    let file = identity(directory.row());
    let answer = area
        .asker()
        .get()
        .and_then(|asker| answer_to(asker.ask(), file, hash));
    if let Some(errno) = answer {
        return errno.into();
    }
    let wanted = area.wanted();
    wanted.directory().put(Some(directory));
    wanted.file().put(file);
    wanted.hash().put(hash);
    wanted.text().put(text.place());
    wanted.length().put(text.len());
    Refusal::FromPage
}
/// Why the page doesn't bring this name, if it has said so already.
#[inline(always)]
fn answer_to(row: &Ask, file: i32, hash: u32) -> Option<Errno> {
    let state = row.state().load();
    if state >= NOTHING || !row.what().is(file) || !row.name().is(hash) {
        return None;
    }
    // One that isn't known here can only be from somebody who ends the program badly.
    Some(Errno::from_number(state.wrapping_neg()).unwrap_or(Errno::EIO))
}
/// A number that stands for a file as long as it exists, whatever row it has. Volumes in memory count for themselves.
#[inline(always)]
fn identity(row: &Inode) -> i32 {
    let file = row.file().get() & !store::ON_DISK;
    if row.volume().is(store::FIRST_VOLUME) {
        file
    } else {
        -file
    }
}

/// After the answer `FROM_PAGE` this asks for the name that was missing. Then the call waits for what this answers, and is made
/// again whatever wakes it. It is made again at once when there is an answer already.
#[unsafe(no_mangle)]
pub extern "C" fn ask(caller: u32) -> Reply {
    let (me, outside) = begin(caller);
    me.area().asker().put(Some(me.slot));
    // Before the question, because an answer that comes after this moves the wake word. Then the wait is over at once.
    let seen = wait_alone(me.slot);
    if has_to_wait(&outside, me) {
        Err(Stop::NotYet(seen))
    } else {
        Ok(0)
    }
    .into()
}
#[inline(always)]
fn has_to_wait(outside: &Outside, me: Caller) -> bool {
    let wanted = me.area().wanted();
    let row = me.slot.ask();
    let state = row.state().load();
    if state != NOTHING && is_same(row, wanted) {
        return state > NOTHING;
    }
    row.what().without_lock().put(wanted.file().get());
    row.name().without_lock().put(wanted.hash().get());
    let number = head().questions().without_lock().next_number();
    row.state().without_lock().store(number);
    let is_sent = host::ask(outside, me.slot, number, wanted);
    if !is_sent {
        row.state().without_lock().store(-Errno::ENOENT.number());
    }
    is_sent
}
#[inline(always)]
fn is_same(row: &Ask, wanted: &Wanted) -> bool {
    row.what().is(wanted.file().get()) && row.name().is(wanted.hash().get())
}
/// The call that has asked is over, whatever ended it. The next one asks anew.
#[unsafe(no_mangle)]
pub extern "C" fn asked_over(caller: u32) {
    let me = Caller::of(caller);
    me.area().asker().put(None);
    me.slot.ask().state().without_lock().store(NOTHING);
}

// For the page

/// The page's answer to question `number` of the caller: 0 when the name is there now, or an errno below that. Whether the thread
/// still waits for it.
#[unsafe(no_mangle)]
pub extern "C" fn answer(caller: u32, number: i32, errno: i32) -> bool {
    let (me, mut outside) = begin(caller);
    let is_heard = me.slot.ask().state().without_lock().replace(number, errno);
    if is_heard {
        lock::wake_one(&mut outside, me.worker, me.slot);
    }
    is_heard
}
/// Whether the thread with this number is there and waits for the answer to its question `number`.
#[unsafe(no_mangle)]
pub extern "C" fn still_asks(caller: u32, pid: i32, number: i32) -> bool {
    let Caller { slot, thread, .. } = Caller::of(caller);
    is_alive(thread)
        && thread.pid().is(Pid(pid))
        && thread.kill().is(None)
        && slot.ask().state().load() == number
}
