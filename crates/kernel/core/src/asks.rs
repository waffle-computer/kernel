//! Names that only the page can bring, as those of a system whose files come over the network. A walk that misses one in such a
//! directory answers [`Refusal::FromPage`]. Then the part beside the program has [`ask`] send the page a question, waits, and makes
//! the call again. By then the name is there, or [`missed`] finds the errno that the page has answered.
//!
//! The question and its answer are in a row that each thread has for that. JavaScript writes the question, because a signal handler
//! can ask something too while the call that it interrupted still waits, and only JavaScript knows when handlers begin and end.
use crate::calls::begin;
use crate::held::keep_starts;
use crate::waits::wait_alone;
use abi::layout::{Errno, store};
use abi::{Numbered, Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::host;
use ground::ids::InodeId;
use ground::lock;
use ground::tables::area::Area;
use ground::tables::store::{Ask, Inode};

const NOTHING: i32 = 0;
/// The page has brought something, so the thread looks once more.
const LOOK_AGAIN: i32 = -(Errno::EAGAIN as i32);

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
    if state >= NOTHING || state == LOOK_AGAIN || !row.what().is(file) || !row.name().is(hash) {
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
/// again whatever wakes it. It is made again at once when there is an answer already. `first` and `second` are where its paths
/// begin, or `NONE`.
#[unsafe(no_mangle)]
pub extern "C" fn ask(caller: u32, first: i32, second: i32) -> Reply {
    let (me, mut outside) = begin(caller);
    let area = me.area();
    if let Err(refusal) = keep_starts(&mut outside, me, first, second) {
        return Err::<u32, _>(Stop::from(refusal)).into();
    }
    // Before the question, because an answer that comes after this moves the wake word. Then the wait is over at once.
    let seen = wait_alone(me.slot);
    let has_to_wait = host::ask(&outside, me.slot, area.wanted());
    // While it waits, other programs run in this Worker, for whom the answer is not. So a call that has waited comes here again.
    area.asker().put((!has_to_wait).then_some(me.slot));
    if has_to_wait {
        Err(Stop::NotYet(seen))
    } else {
        Ok(0)
    }
    .into()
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
