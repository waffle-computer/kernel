//! `ioctl` on a terminal.
use super::line;
use super::notes::go_on;
use super::open::{NO_MASTER, open_other_side};
use super::screen::visible;
use super::sessions::{
    self, NOBODY, Size, WhenDeaf, in_foreground, may_set_foreground, own, resize, set_foreground,
};
use crate::calls::{Caller, begin};
use crate::held::{Step, opened};
use crate::ioctl;
use crate::waits::wait_in;
use abi::layout::{Errno, FileKind, FlowCall, Flush, Master, ioctl as request, termios};
use abi::{Numbered, Reply, Small, Stop};
use ground::bytes::Bytes;
use ground::ids::{FileId, TerminalId};
use ground::lock::{self, Locked};
use ground::tables::processes::{Pid, Signal};
use ground::tables::terminals::Terminal;

const WORD: u32 = 4;

/// What a program tells and asks about a terminal. What it tells is on the stage, and `arg` says whether it is, because the program
/// may have named a place outside its memory. For a request without a pointer `arg` is the number itself. What it asked for is on the
/// stage after that, and the answer says how many bytes. That of `TIOCGPTPEER` is a descriptor.
#[unsafe(no_mangle)]
pub extern "C" fn set_terminal(caller: u32, fd: i32, asked: u32, arg: i32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if me.thread.uses().is(None) && me.descriptor(fd).is_none() {
            return Err(Errno::EBADF.into());
        }
        let file = opened(me, fd, Step(how))?;
        let is_master = match file.row().kind().get() {
            Some(FileKind::Master) => true,
            Some(FileKind::Tty) => false,
            _ => return Ok(ioctl::ask(locked, caller, file, asked).unpack()?),
        };
        let terminal = file.row().terminal().get();
        let control = Control {
            locked,
            me,
            file,
            terminal,
            row: terminal.row(),
            asked,
            arg,
        };
        let answer = if is_master {
            control.master()?
        } else {
            control.slave()?
        };
        match answer {
            Some(bytes) => Ok(bytes),
            None => control.either(),
        }
    })
    .into()
}
#[derive(Clone, Copy)]
struct Control<'held> {
    locked: Locked<'held>,
    me: Caller,
    file: FileId,
    terminal: TerminalId,
    row: &'static Terminal,
    asked: u32,
    arg: i32,
}
impl Control<'_> {
    #[inline(always)]
    fn stage(self) -> &'static Bytes {
        self.me.area().stage()
    }
    #[inline(always)]
    fn tells(self, value: u32) -> Result<Option<u32>, Stop> {
        self.stage().put_word(0, value);
        Ok(Some(size_of::<u32>() as u32))
    }
    /// What the program has put onto the stage.
    #[inline(always)]
    fn told(self) -> Result<&'static Bytes, Errno> {
        if self.arg == 0 {
            return Err(Errno::EFAULT);
        }
        Ok(self.stage())
    }

    /// Nothing for what both sides serve.
    #[inline(always)]
    fn master(self) -> Result<Option<u32>, Stop> {
        match self.asked {
            request::TIOCGPTN => self.tells(self.terminal.index()),
            request::TIOCSPTLCK => {
                let is_locked = self.told()?.word(0) != 0;
                self.locked.set(self.row.is_locked(), is_locked);
                Ok(Some(0))
            }
            request::TIOCGPTLCK => self.tells(self.row.is_locked().get() as u32),
            request::TIOCGPTPEER => {
                let fd = open_other_side(self.locked, self.me, self.file, self.arg)?;
                Ok(Some(fd.small()))
            }
            request::TIOCGPGRP => self.tells(self.row.foreground().get().0 as u32),
            request::TIOCGSID if self.row.session().is(NOBODY) => Err(Errno::ENOTTY.into()),
            request::TIOCGSID => self.tells(self.row.session().get().0 as u32),
            request::FIONREAD => self.tells(visible(self.row)),
            // It would be about what is typed, and that never stops here.
            request::TCXONC => match FlowCall::from_number(self.arg) {
                Some(_) => Ok(Some(0)),
                None => Err(Errno::EINVAL.into()),
            },
            request::TCFLSH => {
                self.flush_master()?;
                Ok(Some(0))
            }
            // Only settings, which both sides share, wait for the foreground.
            request::TCSBRK => Ok(Some(0)),
            _ => Ok(None),
        }
    }
    /// The input of this side is what the program has printed, and its output is what was typed.
    #[inline(always)]
    fn flush_master(self) -> Result<(), Errno> {
        let what = Flush::from_number(self.arg).ok_or(Errno::EINVAL)?;
        if what != Flush::Output {
            line::flush(self.locked, self.terminal, Flush::Output);
        }
        if what != Flush::Input {
            line::drop_waiting(self.locked, self.row);
        }
        go_on(self.locked, self.terminal);
        Ok(())
    }
    /// The same for the other side.
    #[inline(always)]
    fn slave(self) -> Result<Option<u32>, Stop> {
        if self.row.master().is(Master::Nobody) {
            let is_foreground = self.asked == request::TIOCSPGRP;
            let errno = if is_foreground {
                Errno::ENOTTY
            } else {
                Errno::EIO
            };
            return Err(errno.into());
        }
        let (locked, process) = (self.locked, self.me.process);
        let is_own = own(process) == Some(self.terminal);
        let needs_own = matches!(
            self.asked,
            request::TIOCGPGRP | request::TIOCGSID | request::TIOCSPGRP | request::TIOCNOTTY
        );
        if needs_own && !is_own {
            return Err(Errno::ENOTTY.into());
        }
        match self.asked {
            request::TIOCGPTPEER => Err(NO_MASTER.into()),
            request::TIOCGPGRP => self.tells(self.row.foreground().get().0 as u32),
            request::TIOCGSID => self.tells(self.row.session().get().0 as u32),
            request::TIOCSPGRP => {
                may_set_foreground(locked, self.me, self.file)?;
                let group = Pid(self.told()?.word(0) as i32);
                set_foreground(locked, process, self.row, group)?;
                Ok(Some(0))
            }
            request::TIOCSCTTY => {
                let may_read = self.file.row().flags().get().may_read();
                sessions::take(locked, process, self.terminal, may_read)?;
                Ok(Some(0))
            }
            request::TIOCNOTTY => {
                sessions::give_up(locked, process, self.terminal);
                Ok(Some(0))
            }
            request::FIONREAD => self.tells(line::readable(self.row.line())),
            _ => Ok(None),
        }
    }
    /// A `write` that has begun goes on with the settings that it began with, so whoever waits for output waits for the end of that.
    /// Not to wait is only for reading and writing.
    #[inline(always)]
    fn after_writer(self) -> Result<(), Stop> {
        let writer = self.row.writer();
        if writer.is(None) || writer.is(Some(self.me.slot)) {
            return Ok(());
        }
        let seen = wait_in(self.locked, self.me, self.file, self.row.room_wait());
        Err(Stop::NotYet(seen))
    }
    /// What both sides serve.
    #[inline(always)]
    fn either(self) -> Result<u32, Stop> {
        let (locked, row) = (self.locked, self.row);
        match self.asked {
            request::TCGETS => {
                for (index, word) in row.settings().words().iter().enumerate() {
                    self.stage()
                        .put_word(index as u32 * WORD, word.get() as u32);
                }
                return Ok(termios::WORDS);
            }
            request::TIOCGWINSZ => {
                let size = Size::of(row);
                self.stage().put_word(0, size.letters);
                self.stage().put_word(4, size.points);
                return Ok(8);
            }
            request::TIOCSWINSZ => {
                let told = self.told()?;
                let (letters, points) = (told.word(0), told.word(4));
                resize(locked, self.terminal, Size { letters, points });
                return Ok(0);
            }
            request::TCSETS | request::TCSETSW | request::TCSETSF => {}
            request::TCFLSH | request::TCSBRK | request::TCXONC => {}
            _ => return Err(Errno::ENOTTY.into()),
        }
        // Only for the foreground is what follows.
        in_foreground(locked, self.me, self.file, Signal::TTOU, WhenDeaf::GoesOn)?;
        match self.asked {
            request::TCSETS | request::TCSETSW | request::TCSETSF => {
                let told = self.told()?;
                if self.asked != request::TCSETS {
                    self.after_writer()?;
                }
                if self.asked == request::TCSETSF {
                    line::flush(locked, self.terminal, Flush::Input);
                }
                line::set(locked, row, told);
                go_on(locked, self.terminal);
            }
            request::TCFLSH => {
                let what = Flush::from_number(self.arg).ok_or(Errno::EINVAL)?;
                line::flush(locked, self.terminal, what);
                go_on(locked, self.terminal);
            }
            // Output counts as sent once it is in the ring, as for every pseudo-terminal on Linux.
            request::TCSBRK => {}
            request::TCXONC => {
                let call = FlowCall::from_number(self.arg).ok_or(Errno::EINVAL)?;
                if let FlowCall::SendStop | FlowCall::SendStart = call {
                    self.after_writer()?;
                }
                line::change_flow(locked, row, call);
                go_on(locked, self.terminal);
            }
            _ => return Err(Errno::ENOTTY.into()),
        }
        Ok(0)
    }
}
