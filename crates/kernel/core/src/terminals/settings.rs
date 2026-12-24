//! `ioctl` on a terminal.
use super::line;
use super::notes::go_on;
use super::open::open_other_side;
use super::screen::visible;
use super::sessions::{self, Size, WhenDeaf, in_foreground, own, resize, set_foreground};
use crate::calls::{Caller, begin};
use crate::held::{Step, opened};
use abi::layout::{Errno, FileKind, Flush, Master, ioctl as request, termios};
use abi::{Numbered, Refusal, Reply, Small, Stop};
use ground::Cut;
use ground::bytes::Bytes;
use ground::ids::{FileId, TerminalId};
use ground::lock::{self, Locked};
use ground::tables::processes::{Pid, Signal};
use ground::tables::terminals::{Settings, Terminal};

/// What a program tells and asks about a terminal. What it tells is on the stage, and `arg` says whether it is, because the program
/// may have named a place outside its memory. For a request without a pointer `arg` is the number itself. What it asked for is on the
/// stage after that, and the answer says how many bytes. That of `TIOCGPTPEER` is a descriptor.
#[unsafe(no_mangle)]
pub extern "C" fn set_terminal(caller: u32, fd: i32, asked: u32, arg: i32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let file = opened(me, fd, Step(how))?;
        let is_master = match file.row().kind().get() {
            Some(FileKind::Master) => true,
            Some(FileKind::Tty) => false,
            _ => return Err(Refusal::NotHere.into()),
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
        if is_master {
            control.master()
        } else {
            control.slave()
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
    fn tells(self, value: u32) -> Result<u32, Stop> {
        self.stage().put_word(0, value);
        Ok(size_of::<u32>() as u32)
    }
    /// What the program has put onto the stage.
    #[inline(always)]
    fn told(self) -> Result<&'static Bytes, Errno> {
        if self.arg == 0 {
            return Err(Errno::EFAULT);
        }
        Ok(self.stage())
    }

    #[inline(always)]
    fn master(self) -> Result<u32, Stop> {
        match self.asked {
            request::TIOCGPTN => self.tells(self.terminal.index()),
            request::TIOCSPTLCK => {
                let is_locked = self.told()?.word(0) != 0;
                self.locked.set(self.row.is_locked(), is_locked);
                Ok(0)
            }
            request::TIOCGPTLCK => self.tells(self.row.is_locked().get() as u32),
            request::TIOCGPTPEER => {
                let fd = open_other_side(self.locked, self.me, self.file, self.arg)?;
                Ok(fd.small())
            }
            request::TIOCGPGRP => self.tells(self.row.foreground().get().0 as u32),
            request::FIONREAD => self.tells(visible(self.row)),
            _ => self.either(),
        }
    }
    #[inline(always)]
    fn slave(self) -> Result<u32, Stop> {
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
            request::TIOCGPGRP => self.tells(self.row.foreground().get().0 as u32),
            request::TIOCGSID => self.tells(self.row.session().get().0 as u32),
            request::TIOCSPGRP => {
                let group = Pid(self.told()?.word(0) as i32);
                set_foreground(locked, self.me, self.file, group).map(|()| 0)
            }
            request::TIOCSCTTY => {
                sessions::take(locked, process, self.terminal)?;
                Ok(0)
            }
            request::TIOCNOTTY => {
                sessions::give_up(locked, process, self.terminal);
                Ok(0)
            }
            request::FIONREAD => self.tells(line::readable(self.row.line())),
            _ => self.either(),
        }
    }
    /// What both sides serve.
    #[inline(always)]
    fn either(self) -> Result<u32, Stop> {
        let (locked, row) = (self.locked, self.row);
        match self.asked {
            request::TCGETS => {
                for index in 0..Settings::WORDS {
                    let word = row.settings().words().at(index).get();
                    self.stage().put_word(index * 4, word as u32);
                }
                return Ok(termios::WORDS);
            }
            request::TIOCGWINSZ => {
                let halves = |low: u32, high: u32| low & 0xffff | high << 16;
                let letters = halves(row.rows().get(), row.columns().get());
                let points = halves(row.width().get(), row.height().get());
                self.stage().put_word(0, letters);
                self.stage().put_word(4, points);
                return Ok(8);
            }
            _ => {}
        }
        in_foreground(locked, self.me, self.file, Signal::TTOU, WhenDeaf::GoesOn)?;
        match self.asked {
            request::TIOCSWINSZ => {
                let told = self.told()?;
                let (letters, points) = (told.word(0), told.word(4));
                let size = Size {
                    rows: letters & 0xffff,
                    columns: letters >> 16,
                    width: points & 0xffff,
                    height: points >> 16,
                };
                resize(locked, self.terminal, size);
            }
            request::TCSETS | request::TCSETSW | request::TCSETSF => {
                let told = self.told()?;
                if self.asked == request::TCSETSF {
                    line::flush(locked, row, Flush::Input);
                }
                line::set(locked, row, told);
                go_on(locked, self.terminal);
            }
            request::TCFLSH => {
                let what = Flush::from_number(self.arg).ok_or(Errno::EINVAL)?;
                line::flush(locked, row, what);
                go_on(locked, self.terminal);
            }
            // Output counts as sent once it is in the ring, as for every pseudo-terminal on Linux.
            request::TCSBRK => {}
            request::TCXONC if (0..=3).contains(&self.arg) => {}
            request::TCXONC => return Err(Errno::EINVAL.into()),
            _ => return Err(Errno::ENOTTY.into()),
        }
        Ok(0)
    }
}
