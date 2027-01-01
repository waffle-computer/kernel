//! What is left of a file whose contents another one has taken the place of. The file is the new one from the first change on: its size,
//! and what stands for its contents, which are elsewhere. So nobody reads the pages that it still has from before.
//!
//! These may be more than one change can take away. All of them go in one hold of the lock, so that the file is still the same one, and
//! nobody comes to it in between. Whoever has the lock can be cut off all the same. For that the row of the source leads on to a second
//! one for as long as there are such pages, and whoever needs the pages of the file next takes the rest away first. So does a save. The
//! second one is that of the source before, if the file had any. A source alone is never so long that it has two.
use crate::entries::free_pieces;
use crate::inodes::dirty_inode;
use crate::pages::{cut_pages, has_pages, most_named};
use abi::layout::FileType;
use ground::edit::Edit;
use ground::ids::{EntryId, InodeId};
use ground::tables::store::NamePiece;
use ground::word::{Named, OrZero, Word};

/// Where the row of its source leads on, for a file whose contents are elsewhere.
#[inline(always)]
pub fn behind_source(file: InodeId) -> Option<&'static Word<OrZero<EntryId>>> {
    let row = file.row();
    if !row.mode().get().is(FileType::File) {
        return None;
    }
    let source = EntryId::from_word(row.aux().get())?;
    Some(NamePiece::next(source.piece()))
}
/// The file has no pages from before when this is over. A change that goes on begins here: it may take what is free now and write over it,
/// and then nobody could take back that it is free.
#[inline(always)]
pub fn finish(edit: Edit, file: InodeId) {
    let has_former = behind_source(file).is_some_and(|behind| !behind.is(None));
    if has_former {
        drop_former(edit, file, most_named(file.row()));
        edit.savepoint();
    }
}
/// Takes away what nobody sees of a file whose contents are elsewhere, before it gets others. These pages may be from before, or from a
/// fill that was cut short: one that goes on finds them gone, and begins again. They take room until then, which the new contents can
/// have. What came before in this hold can't be taken back then.
#[inline(always)]
pub fn drop_unseen(edit: Edit, file: InodeId) {
    let has_unseen = behind_source(file).is_some() && has_pages(file.row());
    if has_unseen {
        drop_former(edit, file, most_named(file.row()));
        edit.savepoint();
    }
}
/// Takes away the pages from before of a file that is marked, of which it has `left` at most. What came before in this hold can't be
/// taken back then.
#[inline(never)]
pub fn drop_former(edit: Edit, file: InodeId, left: u32) {
    let mut left = left;
    while left > 0 {
        edit.savepoint();
        edit.open(file);
        left = cut_pages(edit, file, left, 0);
        // The disk hears how far it was cut.
        dirty_inode(edit, file);
    }
    if let Some(behind) = behind_source(file) {
        free_pieces(edit, file.row().volume().get(), behind.get());
        edit.set(behind, None);
    }
}
