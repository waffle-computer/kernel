//! Closures of `Command::spawn` in a program with threads. The output is the same on Linux and
//! Waffle.
#![feature(process_chroot, process_setsid, setgroups)]

#[path = "../seen.rs"]
mod seen;

use std::env;
use std::fs::{self, File, Permissions};
use std::io::{self, Read, Write};
use std::mem;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::ptr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use seen::{DIRECTORY, action, describe, no_children, place, say, set, sigpipe, this_program};

/// What a process of this program is asked to do.
const REPORT: &str = "report";
const DESCRIPTORS: &str = "descriptors";
const LEAD_TERMINAL: &str = "lead-terminal";
const FOREGROUND: &str = "foreground";
const CHECK: &str = "check";
const ANSWER: &str = "answer";
const REFUSED: &str = "refused";
const IDENTITY: &str = "identity";

const INPUT: &str = "closures-input";
const REACHED: &str = "closures-reached";
const KEPT: &str = "KEPT";
const CHANGING: &str = "CHANGING";
const EXIT_CODE: i32 = 5;
/// Ends a child whose parent never sends the byte that it waits for.
const HANG_CAP_SECONDS: libc::c_uint = 30;

const STARTS: usize = 200;
const GROWTHS: usize = 60;
const LARGE: usize = 64 << 10;
const SMALL: usize = 4000;

fn cvt(result: libc::c_int) -> io::Result<libc::c_int> {
    if result == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(result)
}

/// `command` with `closure`, which runs in the child.
fn with(
    mut command: Command,
    closure: impl FnMut() -> io::Result<()> + Send + Sync + 'static,
) -> Command {
    // SAFETY: the closures here use locks only where the threads of this program hold none.
    unsafe { command.pre_exec(closure) };
    command
}

fn report() -> io::Result<Command> {
    let mut command = this_program()?;
    command.arg(REPORT);
    Ok(command)
}

fn show(name: &str, mut command: Command) {
    let output = match command.output() {
        Ok(output) => output,
        Err(error) => return println!("{name}: {}", describe(&error)),
    };
    print!("{name}: {}", String::from_utf8(output.stdout).unwrap());
    let stderr = String::from_utf8(output.stderr).unwrap();
    if stderr.contains("the closure panics") {
        println!("a panic is reported");
    }
    match (output.status.code(), output.status.signal()) {
        (Some(0), _) => {}
        (Some(code), _) => println!("exited with {code}"),
        (_, Some(libc::SIGABRT)) => println!("ended by SIGABRT"),
        (_, Some(libc::SIGKILL)) => println!("ended by SIGKILL"),
        _ => panic!("{name}: {} {stderr}", output.status),
    }
}

fn in_order() -> io::Result<()> {
    let count = Arc::new(AtomicUsize::new(0));
    let (first, second) = (count.clone(), count.clone());
    let parent = process::id();
    let command = with(report()?, move || {
        assert_ne!(process::id(), parent);
        // SAFETY: getppid only asks for a number.
        assert_eq!(unsafe { libc::getppid() }, parent as libc::pid_t);
        assert_eq!(first.fetch_add(1, Ordering::Relaxed), 0);
        set(c"KEPT", c"closure")?;
        say("first closure")
    });
    let command = with(command, move || {
        assert_eq!(second.fetch_add(1, Ordering::Relaxed), 1);
        say("second closure")
    });
    show("closures", command);
    assert_eq!(count.load(Ordering::Relaxed), 0);
    assert!(env::var_os(KEPT).is_none());
    Ok(())
}

fn after_the_other_steps() -> io::Result<()> {
    assert_eq!(sigpipe(), libc::SIG_IGN);
    let mut command = report()?;
    command
        .stdin(File::open(INPUT)?)
        .current_dir(DIRECTORY)
        .process_group(0)
        .env(KEPT, "command");
    let command = with(command, || {
        let mut input = String::new();
        io::stdin().read_to_string(&mut input)?;
        let default = sigpipe() == libc::SIG_DFL;
        say(&format!(
            "{}, input {input:?}, default SIGPIPE {default}",
            place()?
        ))
    });
    show("after the other steps", command);
    Ok(())
}

fn in_a_session() -> io::Result<()> {
    let mut command = report()?;
    command.setsid(true);
    show(
        "in a session",
        with(command, || say(&format!("closure: {}", place()?))),
    );
    Ok(())
}

/// Leaves the terminal, also as the leader of a group, which can't begin a session.
fn detach() -> io::Result<()> {
    // SAFETY: both calls only change the group and the session of this process.
    let Err(error) = cvt(unsafe { libc::setsid() }) else {
        return Ok(());
    };
    if error.raw_os_error() != Some(libc::EPERM) {
        return Err(error);
    }
    cvt(unsafe { libc::setpgid(0, 0) }).map(drop)
}

fn detached() -> io::Result<()> {
    show("detached", with(report()?, detach));
    let mut leader = report()?;
    leader.process_group(0);
    show("detached leader of a group", with(leader, detach));
    Ok(())
}

/// Closes what a new program would inherit, except the first three and `kept`.
fn close_others(kept: RawFd) -> io::Result<()> {
    let mut others = Vec::new();
    for entry in fs::read_dir("/dev/fd")? {
        let name = entry?.file_name();
        let fd: RawFd = name.to_str().unwrap().parse().unwrap();
        // SAFETY: F_GETFD only asks for the flags.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        // What closes on exec has the pipe that reports a failed start.
        if fd > libc::STDERR_FILENO && fd != kept && flags != -1 && flags & libc::FD_CLOEXEC == 0 {
            others.push(fd);
        }
    }
    for fd in others {
        // SAFETY: nothing uses the descriptor before exec.
        cvt(unsafe { libc::close(fd) })?;
    }
    Ok(())
}

fn close_on_exec(fd: RawFd, closes: bool) -> io::Result<()> {
    let flags = if closes { libc::FD_CLOEXEC } else { 0 };
    // SAFETY: F_SETFD only changes the flags.
    cvt(unsafe { libc::fcntl(fd, libc::F_SETFD, flags) }).map(drop)
}

fn is_open(fd: RawFd) -> bool {
    // SAFETY: F_GETFD only asks for the flags.
    unsafe { libc::fcntl(fd, libc::F_GETFD) != -1 }
}

fn descriptors() -> io::Result<()> {
    let (kept, other) = (File::open(INPUT)?, File::open(INPUT)?);
    close_on_exec(other.as_raw_fd(), false)?;
    let mut command = this_program()?;
    command
        .arg(DESCRIPTORS)
        .arg(kept.as_raw_fd().to_string())
        .arg(other.as_raw_fd().to_string());
    let fd = kept.as_raw_fd();
    let command = with(command, move || {
        close_others(fd)?;
        close_on_exec(fd, false)
    });
    show("descriptors", command);
    // SAFETY: F_GETFD only asks for the flags.
    let flags = cvt(unsafe { libc::fcntl(fd, libc::F_GETFD) })?;
    assert_eq!(flags, libc::FD_CLOEXEC);
    assert!(is_open(other.as_raw_fd()));
    Ok(())
}

fn show_descriptors() {
    let open: Vec<bool> = env::args()
        .skip(2)
        .map(|fd| is_open(fd.parse().unwrap()))
        .collect();
    println!("kept {}, other {}", open[0], open[1]);
}

fn open_terminal() -> io::Result<(OwnedFd, OwnedFd)> {
    let (mut master, mut slave) = (-1, -1);
    // SAFETY: openpty fills in both numbers, and nothing else owns the new descriptors.
    unsafe {
        cvt(libc::openpty(
            &mut master,
            &mut slave,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
        ))?;
        let pair = (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave));
        close_on_exec(master, true)?;
        close_on_exec(slave, true)?;
        Ok(pair)
    }
}

/// The first closure sees the signals as the thread that started the child has them.
fn say_signals() -> io::Result<()> {
    say(&format!(
        "closure: SIGINT ignored {}, SIGTERM blocked {}",
        action(libc::SIGINT) == libc::SIG_IGN,
        is_blocked(libc::SIGTERM)
    ))
}

/// Gives a child the defaults of a new terminal session, with stdin as its terminal.
fn take_terminal() -> io::Result<()> {
    // SAFETY: these calls change only the signals, session and terminal of this process.
    unsafe {
        libc::signal(libc::SIGINT, libc::SIG_DFL);
        let none: libc::sigset_t = mem::zeroed();
        cvt(libc::sigprocmask(libc::SIG_SETMASK, &none, ptr::null_mut()))?;
        cvt(libc::setsid())?;
        cvt(libc::ioctl(0, libc::TIOCSCTTY, 0))?;
    }
    Ok(())
}

fn terminal() -> io::Result<()> {
    let (_master, slave) = open_terminal()?;
    let mut command = this_program()?;
    command
        .arg(LEAD_TERMINAL)
        .stdin(slave)
        .stdout(Stdio::piped());
    // SAFETY: only this thread is blocked for SIGTERM, and both changes are undone below.
    unsafe {
        let mut term: libc::sigset_t = mem::zeroed();
        libc::sigaddset(&mut term, libc::SIGTERM);
        assert_eq!(
            libc::pthread_sigmask(libc::SIG_BLOCK, &term, ptr::null_mut()),
            0
        );
        libc::signal(libc::SIGINT, libc::SIG_IGN);
        show("terminal", with(with(command, say_signals), take_terminal));
        assert!(is_blocked(libc::SIGTERM));
        assert_eq!(action(libc::SIGINT), libc::SIG_IGN);
        libc::signal(libc::SIGINT, libc::SIG_DFL);
        assert_eq!(
            libc::pthread_sigmask(libc::SIG_UNBLOCK, &term, ptr::null_mut()),
            0
        );
    }
    Ok(())
}

fn is_blocked(signal: libc::c_int) -> bool {
    // SAFETY: a null set only asks for the mask.
    unsafe {
        let mut mask: libc::sigset_t = mem::zeroed();
        assert_eq!(
            libc::pthread_sigmask(libc::SIG_BLOCK, ptr::null(), &mut mask),
            0
        );
        libc::sigismember(&mask, signal) == 1
    }
}

fn is_foreground() -> bool {
    // SAFETY: both calls only ask for numbers.
    unsafe { libc::tcgetpgrp(0) == libc::getpgrp() }
}

fn become_foreground() -> io::Result<()> {
    // SAFETY: these calls change only the group of this process and its terminal.
    unsafe {
        cvt(libc::setpgid(0, 0))?;
        libc::signal(libc::SIGTTOU, libc::SIG_IGN);
        cvt(libc::tcsetpgrp(0, libc::getpgrp()))?;
    }
    Ok(())
}

fn lead_terminal() -> io::Result<()> {
    println!(
        "{}, foreground {}, /dev/tty opens {}",
        place()?,
        is_foreground(),
        File::open("/dev/tty").is_ok()
    );
    println!(
        "SIGINT default {}, SIGTERM blocked {}",
        action(libc::SIGINT) == libc::SIG_DFL,
        is_blocked(libc::SIGTERM)
    );
    let mut command = this_program()?;
    command.arg(FOREGROUND);
    assert!(with(command, become_foreground).status()?.success());
    println!("foreground during that {}", is_foreground());
    // SAFETY: a leader of the session may take its terminal back.
    unsafe {
        libc::signal(libc::SIGTTOU, libc::SIG_IGN);
        cvt(libc::tcsetpgrp(0, libc::getpgrp()))?;
    }
    println!("foreground again {}", is_foreground());
    Ok(())
}

fn failures() -> io::Result<()> {
    show(
        "closure before a missing program",
        with(Command::new("./missing"), || Ok(())),
    );
    fs::write("denied", "")?;
    fs::set_permissions("denied", Permissions::from_mode(0o644))?;
    show(
        "closure before a file that isn't a program",
        with(Command::new("./denied"), || Ok(())),
    );
    let mut nowhere = report()?;
    nowhere.current_dir("missing");
    show(
        "closure after a missing directory",
        with(nowhere, || fs::write(REACHED, "")),
    );
    let failing = with(report()?, || Err(io::Error::from_raw_os_error(libc::EPERM)));
    show("failing closure", with(failing, || fs::write(REACHED, "")));
    show(
        "closure with an error of its own",
        with(report()?, || Err(io::ErrorKind::Other.into())),
    );
    assert!(!Path::new(REACHED).exists());
    no_children();
    Ok(())
}

fn endings() -> io::Result<()> {
    show(
        "panicking closure",
        with(report()?, || panic!("the closure panics")),
    );
    show(
        "closure that exits",
        // SAFETY: _exit ends the child at once.
        with(report()?, || unsafe { libc::_exit(EXIT_CODE) }),
    );
    let killed = with(report()?, || {
        // SAFETY: the signal ends the child.
        cvt(unsafe { libc::kill(libc::getpid(), libc::SIGKILL) }).map(drop)
    });
    show("closure that kills its process", killed);
    no_children();
    Ok(())
}

/// `spawn` returns when the program has begun, and doesn't wait for its end.
fn returns_at_exec() -> io::Result<()> {
    let mut command = this_program()?;
    command
        .arg(ANSWER)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let mut child = with(command, || Ok(())).spawn()?;
    // The program may have ended if it waited too long. The status below tells.
    let sent = child.stdin.take().unwrap().write_all(b"?");
    let output = child.wait_with_output()?;
    let status = output.status;
    assert!(status.success(), "spawn waited for the program: {status}");
    sent?;
    print!(
        "spawn returns before the program ends: {}",
        String::from_utf8(output.stdout).unwrap()
    );
    Ok(())
}

fn answer() -> io::Result<()> {
    // SAFETY: alarm only sets a timer of this process.
    unsafe { libc::alarm(HANG_CAP_SECONDS) };
    io::stdin().read_exact(&mut [0])?;
    say("answered")
}

/// The closure waits for an answer that only another thread of its parent can give.
fn answered_by_a_thread() -> io::Result<()> {
    let (mut asked, mut ask) = io::pipe()?;
    let (mut answer, mut answers) = io::pipe()?;
    let thread = thread::spawn(move || {
        asked.read_exact(&mut [0])?;
        answers.write_all(b"!")
    });
    let command = with(report()?, move || {
        ask.write_all(b"?")?;
        answer.read_exact(&mut [0])
    });
    show("closure that waits for a thread of its parent", command);
    thread.join().unwrap()
}

fn is_right(block: &[u8], value: usize) -> bool {
    block.iter().step_by(1000).all(|byte| *byte == value as u8)
}

/// Keeps one more large block now and then, so the memory grows between the starts.
fn grow(starts: &AtomicUsize) {
    let mut blocks: Vec<Vec<u8>> = Vec::new();
    while blocks.len() < GROWTHS {
        if blocks.len() * STARTS > starts.load(Ordering::Relaxed) * GROWTHS {
            thread::yield_now();
            continue;
        }
        blocks.push(vec![blocks.len() as u8; LARGE]);
    }
    for (value, block) in blocks.iter().enumerate() {
        assert!(is_right(block, value));
    }
}

fn allocate(starts: &AtomicUsize) {
    let mut turn = 0;
    while starts.load(Ordering::Relaxed) < STARTS {
        let block = vec![turn as u8; 1 + turn * 37 % SMALL];
        assert!(is_right(&block, turn));
        turn += 1;
    }
}

fn change_environment(starts: &AtomicUsize) {
    let mut turn = 0;
    while starts.load(Ordering::Relaxed) < STARTS {
        let value = "x".repeat(turn % 100);
        // SAFETY: std's lock orders this with every other use of the environment here.
        unsafe { env::set_var(CHANGING, &value) };
        assert_eq!(env::var(CHANGING).as_deref(), Ok(value.as_str()));
        // SAFETY: as above.
        unsafe { env::remove_var(CHANGING) };
        turn += 1;
    }
}

/// Changes in the child what the parent must keep.
fn change_all(data: &[usize]) -> io::Result<()> {
    assert!(data.iter().enumerate().all(|(at, value)| at == *value));
    env::set_current_dir("/")?;
    set(c"KEPT", c"child")?;
    // SAFETY: this changes only the child.
    unsafe { libc::signal(libc::SIGUSR1, libc::SIG_IGN) };
    Ok(())
}

fn start(number: usize, data: &Arc<Vec<usize>>) -> io::Result<()> {
    let mut command = this_program()?;
    command.arg(CHECK);
    // An environment of its own replaces that of the child, with what the closure changed.
    let mut kept = "child";
    if number.is_multiple_of(2) {
        kept = "command";
        command.env(KEPT, kept);
    }
    command.arg(kept);
    let data = data.clone();
    let status = with(command, move || change_all(&data)).status()?;
    if status.success() {
        return Ok(());
    }
    Err(io::Error::other(format!("child {number}: {status}")))
}

fn start_all(starts: &AtomicUsize, data: &Arc<Vec<usize>>) -> io::Result<()> {
    for number in 0..STARTS {
        start(number, data)?;
        starts.fetch_add(1, Ordering::Relaxed);
    }
    Ok(())
}

fn check() -> io::Result<()> {
    assert_eq!(env::var(KEPT).ok(), env::args().nth(2));
    assert_eq!(env::current_dir()?, Path::new("/"));
    assert_eq!(action(libc::SIGUSR1), libc::SIG_IGN);
    Ok(())
}

fn beside_busy_threads() -> io::Result<()> {
    // SAFETY: no other thread uses the environment yet.
    unsafe { env::set_var(KEPT, "parent") };
    let directory: PathBuf = env::current_dir()?;
    let data: Arc<Vec<usize>> = Arc::new((0..SMALL).collect());
    let starts = AtomicUsize::new(0);
    thread::scope(|scope| {
        for other in [grow, allocate, change_environment] {
            let starts = &starts;
            scope.spawn(move || other(starts));
        }
        if let Err(error) = start_all(&starts, &data) {
            eprintln!("{error}");
            // The scope would wait for threads that wait for the next start.
            process::exit(1);
        }
    });
    assert_eq!(env::var(KEPT).as_deref(), Ok("parent"));
    assert!(env::var_os(CHANGING).is_none());
    assert_eq!(env::current_dir()?, directory);
    assert_eq!(action(libc::SIGUSR1), libc::SIG_DFL);
    assert_eq!(sigpipe(), libc::SIG_IGN);
    assert_eq!(Arc::strong_count(&data), 1);
    no_children();
    println!("{STARTS} starts beside busy threads: all right, and the parent is as before");
    Ok(())
}

/// Linux may change these. Waffle has to refuse them, also beside a closure.
fn identity() -> io::Result<()> {
    let changes: [(&str, fn(&mut Command) -> &mut Command); 4] = [
        ("uid", |command| command.uid(1)),
        ("gid", |command| command.gid(1)),
        ("groups", |command| command.groups(&[])),
        ("chroot", |command| command.chroot("/")),
    ];
    let reached = env::current_dir()?.join(REACHED);
    for (name, change) in changes {
        let mut command = report()?;
        change(&mut command);
        let file = reached.clone();
        let result = with(command, move || fs::write(&file, "")).output();
        let kind = result.map_err(|error| error.kind()).err();
        assert_eq!(kind, Some(io::ErrorKind::Unsupported), "{name}");
        assert!(!reached.exists(), "{name}");
        println!("{name}: refused");
    }
    Ok(())
}

fn all() -> io::Result<()> {
    fs::create_dir(DIRECTORY)?;
    fs::write(INPUT, "input")?;
    // It never runs again, so the program has a second thread in every case.
    let idle = thread::spawn(thread::park);
    in_order()?;
    after_the_other_steps()?;
    in_a_session()?;
    detached()?;
    descriptors()?;
    terminal()?;
    failures()?;
    endings()?;
    returns_at_exec()?;
    answered_by_a_thread()?;
    thread::spawn(|| -> io::Result<()> {
        show(
            "start from another thread",
            with(report()?, || place().map(drop)),
        );
        Ok(())
    })
    .join()
    .unwrap()?;
    beside_busy_threads()?;
    idle.thread().unpark();
    idle.join().unwrap();
    Ok(())
}

fn main() -> io::Result<()> {
    match env::args().nth(1).as_deref() {
        None => all()?,
        Some(REPORT) => println!("{}, KEPT {:?}", place()?, env::var(KEPT).ok()),
        Some(DESCRIPTORS) => show_descriptors(),
        Some(LEAD_TERMINAL) => lead_terminal()?,
        Some(FOREGROUND) => println!("foreground child: {}, {}", place()?, is_foreground()),
        Some(CHECK) => check()?,
        Some(ANSWER) => answer()?,
        Some(REFUSED) => show(REFUSED, with(report()?, || Ok(()))),
        Some(IDENTITY) => identity()?,
        Some(mode) => panic!("unexpected child mode {mode}"),
    }
    Ok(())
}
