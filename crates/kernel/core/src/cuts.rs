//! `truncate`, which finds its file by a path. It opens nothing for that, so it also works when there is no room for one more open file.
use crate::asks;
use crate::calls::{Caller, Given, begin};
use crate::files::find_goal;
use crate::needs::Need;
use crate::notices::{By, tell, tell_found};
use crate::pages::Halt;
use crate::path::{Ending, Goal, charge_links};
use crate::proc;
use crate::stat::Head64;
use crate::writes::{is_size, resize, size_of_file};
use abi::layout::{Errno, FileType, Wants, may, open_flag, store, told};
use abi::{LongAnswer, Refusal};
use core::arch::wasm32::v128;
use ground::edit::{Edit, edit};
use ground::host;
use ground::ids::{InodeId, Node};
use ground::lock::Quiet;
use ground::word::Named;

/// Of a long file it takes only a part away, and answers with the number of a [`Begun`]. The same call goes on with that, until the
/// answer is 0.
#[unsafe(no_mangle)]
pub extern "C" fn truncate_at(
    caller: u32,
    directory: i32,
    size: i64,
    begun: u64,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> LongAnswer {
    let (me, mut outside) = begin(caller);
    // Once here, because each step below asks for it again.
    let given = Given::new(directory, true, bytes, Head64(a, b, c, d)).loaded(me);
    let ms = host::now(&outside);
    let left = edit(&mut outside, me.worker, |edit| {
        // Whether there is such a file counts only after this.
        is_size(size)?;
        let is_first = begun == OVER;
        let found = if is_first {
            find_to_cut(edit, me, given, size)?
        } else {
            Begun(begun).find(edit.quiet(), me, given)?
        };
        let Some(inode) = found else {
            return Ok(OVER);
        };
        // Others may have changed the file since the first step. All of this call comes before that, so a later one only takes more
        // away, and the call is over when there is nothing to take.
        let size = size_of_file(size)?;
        let row = inode.row();
        let has_more = is_first || row.aux().is(0) && row.size().get() > size;
        if has_more && cut(edit, me, inode, size, ms)? {
            return Ok(Begun::of(inode).0);
        }
        tell_cut(edit, me, given, inode);
        Ok(OVER)
    });
    charge_links(&outside, me.area());
    left.into()
}
const OVER: u64 = 0;

/// Which file a call has begun to cut: its volume, its row and its number, from the top. The path may lead to another one by the next
/// step, and the row may be another one's.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Begun(u64);
impl Begun {
    const FILE_BITS: u32 = store::ON_DISK.trailing_zeros();
    /// Memory has no room for so many rows.
    const ROW_BITS: u32 = 28;
    const VOLUME: u32 = Begun::FILE_BITS + Begun::ROW_BITS;
    #[inline(always)]
    fn of(inode: InodeId) -> Begun {
        const { assert!((store::MAX_VOLUMES as u64) << Begun::VOLUME <= 1 << 63) };
        let row = inode.row();
        let file = row.file().get() & !store::ON_DISK;
        let volume = row.volume().get() as u64;
        Begun(volume << Begun::VOLUME | (inode.number() as u64) << Begun::FILE_BITS | file as u64)
    }
    #[inline(always)]
    fn is_same_file(self, other: Begun) -> bool {
        const ROW: u64 = ((1 << Begun::ROW_BITS) - 1) << Begun::FILE_BITS;
        (self.0 ^ other.0) & !ROW == 0
    }
    /// The file, if it is still there.
    #[inline(always)]
    fn find(self, quiet: Quiet, me: Caller, given: Given) -> Result<Option<InodeId>, Refusal> {
        if let Some(inode) = self.at_its_row() {
            return Ok(Some(inode));
        }
        // One that was saved can have left memory. The path brings it back, on whatever row is free.
        let found = given
            .by(quiet, me)
            .and_then(|question| find_goal(quiet, question));
        match found.map(Goal::named) {
            Ok(Node::Stored(inode)) if self.is_same_file(Begun::of(inode)) => Ok(Some(inode)),
            Err(waits @ (Refusal::Busy | Refusal::Needs | Refusal::FromPage)) => Err(waits),
            _ => Ok(None),
        }
    }
    #[inline(always)]
    fn at_its_row(self) -> Option<InodeId> {
        let number = (self.0 >> Begun::FILE_BITS) as i32 & ((1 << Begun::ROW_BITS) - 1);
        let inode = InodeId::from_word(number)?;
        // A free row still has the number of its last file, but nothing to cut.
        (Begun::of(inode) == self).then_some(inode)
    }
}

/// The first step looks at what the caller may do. Nothing when there is a file without contents that it could take away.
#[inline(always)]
fn find_to_cut(
    edit: Edit,
    me: Caller,
    given: Given,
    size: i64,
) -> Result<Option<InodeId>, Refusal> {
    let question = given.by(edit.quiet(), me)?;
    let inode = match find_goal(edit.quiet(), question)?.ending() {
        Ending::File(Node::Stored(inode)) => inode,
        // It has no size that somebody could change.
        Ending::Nameless(_) => return Err(Errno::EINVAL.into()),
        Ending::File(Node::Computed(link)) if proc::is_link(link) => {
            return Err(Errno::EINVAL.into());
        }
        Ending::File(Node::Computed(file)) => {
            proc::may_open(edit.quiet(), question.who.uid, file, open_flag::WRITE)?;
            size_of_file(size)?;
            return Ok(None);
        }
    };
    let row = inode.row();
    let mode = row.mode().get();
    if mode.is(FileType::Dir) {
        return Err(Errno::EISDIR.into());
    }
    // Before its mode counts, as on Linux.
    if !mode.is(FileType::File) {
        return Err(Errno::EINVAL.into());
    }
    if !question.who.may(row, mode, may::WRITE) {
        return Err(Errno::EACCES.into());
    }
    let size = size_of_file(size)?;
    if size > 0.0 && !row.aux().is(0) {
        asks::contents(me.area(), inode, Wants::ToChange).unpack()?;
    }
    Ok(Some(inode))
}
/// Takes the end of the file away, or a part of it. Answers whether there is more.
#[inline(always)]
fn cut(edit: Edit, me: Caller, inode: InodeId, size: f64, ms: f64) -> Result<bool, Refusal> {
    let resized = resize(edit, me.process, inode, size, ms);
    resized.map_err(|halt| match halt {
        Halt::Refused(refusal) => refusal,
        Halt::Cold(page) => Need::Page(inode, page).note(me.area()),
        // Nobody changes a file while this has the lock.
        Halt::Torn => ground::trap(),
    })
}
/// Once for the whole call.
#[inline(always)]
fn tell_cut(edit: Edit, me: Caller, given: Given, inode: InodeId) {
    match given.by(edit.quiet(), me) {
        Ok(question) => tell_found(*edit, told::WRITTEN, inode, question),
        // The descriptor where the path starts is closed by now.
        Err(_) => tell(*edit, told::WRITTEN, inode, By::Unknown, 0),
    }
}
