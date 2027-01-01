//! Groups, sessions and closures of `Command`. The output is the same on Linux and Waffle.
#![feature(process_setsid)]

use std::env;
use std::ffi::CStr;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::mem::MaybeUninit;
use std::os::unix::fs::symlink;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{self, Child, Command, Stdio};
use std::ptr;

/// What a child is asked to do.
const REPORT: &str = "report";
const REPLACE: &str = "replace";
const HOLD: &str = "hold";

const DIRECTORY: &str = "commands-child";
const INPUT: &str = "commands-input";
const OUTPUT: &str = "commands-output";
/// A link to this program that only `DIRECTORY` holds.
const TOOL: &str = "commands-tool";
const VALUE: &str = "VALUE";
const EXECUTED_BY: &str = "EXECUTED_BY";
const NO_SUCH_GROUP: libc::pid_t = libc::pid_t::MAX;

type Prepare = fn(&mut Command, libc::pid_t);

/// Each entry replaces a process of its own with what it prepares.
const REPLACEMENTS: [(&str, Prepare); 10] = [
    ("own group", |command, _| {
        command.process_group(0);
    }),
    ("joined group", |command, leader| {
        command.process_group(leader).arg(leader.to_string());
    }),
    ("session", |command, _| {
        command.setsid(true);
    }),
    ("own group and session", |command, _| {
        command.process_group(0).setsid(true);
    }),
    ("joined group and session", |command, leader| {
        command.process_group(leader).setsid(true);
    }),
    ("closures", closures),
    ("closure after the other steps", closure_last),
    ("failing closure", failing_closure),
    ("closure before a missing program", |command, _| {
        *command = Command::new("./missing");
        // SAFETY: exec() runs the closure in this process, which has one thread.
        unsafe { command.pre_exec(|| say("closure ran")) };
    }),
    ("closure changes environment and directory", |command, _| {
        *command = Command::new(TOOL);
        command.arg(REPORT);
        // SAFETY: exec() runs the closure in this process, which has one thread.
        unsafe { command.pre_exec(move_in) };
    }),
];

fn say(text: &str) -> io::Result<()> {
    println!("{text}");
    Ok(())
}

fn closures(command: &mut Command, _: libc::pid_t) {
    let pid = process::id();
    command.env(EXECUTED_BY, pid.to_string());
    command.env(VALUE, "command");
    // SAFETY: exec() runs the closures in this process, which has one thread.
    unsafe {
        command.pre_exec(move || {
            assert_eq!(process::id(), pid);
            // The command has its own environment, so its program doesn't see this one.
            set(c"VALUE", c"closure")?;
            say("first closure")
        });
        command.pre_exec(|| say("second closure"));
    }
}

fn closure_last(command: &mut Command, _: libc::pid_t) {
    assert_eq!(sigpipe(), libc::SIG_IGN);
    let input = File::open(INPUT).unwrap();
    command.stdin(input).current_dir(DIRECTORY).setsid(true);
    // SAFETY: exec() runs the closure in this process, which has one thread.
    unsafe { command.pre_exec(say_what_is_done) };
}

fn say_what_is_done() -> io::Result<()> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let default = sigpipe() == libc::SIG_DFL;
    say(&format!(
        "{}, input {input:?}, default SIGPIPE {default}",
        place()?
    ))
}

fn sigpipe() -> libc::sighandler_t {
    let mut action = MaybeUninit::uninit();
    // SAFETY: a successful query fills in the action and changes nothing.
    unsafe {
        assert_eq!(
            libc::sigaction(libc::SIGPIPE, ptr::null(), action.as_mut_ptr()),
            0
        );
        action.assume_init().sa_sigaction
    }
}

fn failing_closure(command: &mut Command, _: libc::pid_t) {
    command.current_dir(DIRECTORY).process_group(0);
    // SAFETY: exec() runs the closures in this process, which has one thread.
    unsafe {
        command.pre_exec(|| Err(io::Error::other("refused")));
        command.pre_exec(|| say("not reached"));
    }
}

fn move_in() -> io::Result<()> {
    set(c"VALUE", c"closure")?;
    set(c"PATH", c".")?;
    env::set_current_dir(DIRECTORY)
}

fn set(name: &CStr, value: &CStr) -> io::Result<()> {
    // std's own setter waits for the lock that exec() holds.
    // SAFETY: both strings end with NUL and no other thread reads the environment.
    if unsafe { libc::setenv(name.as_ptr(), value.as_ptr(), 1) } == 0 {
        return Ok(());
    }
    Err(io::Error::last_os_error())
}

fn describe(error: &io::Error) -> String {
    let name = match error.raw_os_error() {
        Some(libc::ENOENT) => "ENOENT",
        Some(libc::EPERM) => "EPERM",
        Some(libc::EINVAL) => "EINVAL",
        _ => return error.to_string(),
    };
    name.to_owned()
}

/// The group to join, which the parent names last.
fn leader() -> Option<libc::pid_t> {
    env::args().last()?.parse().ok()
}

fn relation(id: libc::pid_t, parents: libc::pid_t) -> &'static str {
    assert!(id > 0 && parents > 0);
    if id == process::id() as libc::pid_t {
        return "own";
    }
    if id == parents {
        return "parent's";
    }
    assert_eq!(Some(id), leader());
    "joined"
}

/// This process's group, session and directory, seen from its parent.
fn place() -> io::Result<String> {
    // SAFETY: these calls only ask for numbers.
    let (group, session) = unsafe {
        let parent = libc::getppid();
        (
            relation(libc::getpgrp(), libc::getpgid(parent)),
            relation(libc::getsid(0), libc::getsid(parent)),
        )
    };
    let moved = env::current_dir()?.ends_with(DIRECTORY);
    Ok(format!("{group} group, {session} session, moved {moved}"))
}

fn report() -> io::Result<()> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let value = env::var(VALUE).unwrap_or_default();
    println!("{}, input {input:?}, value {value:?}", place()?);
    if let Ok(pid) = env::var(EXECUTED_BY) {
        assert_eq!(pid, process::id().to_string());
        println!("same process");
    }
    Ok(())
}

fn replace() -> io::Result<()> {
    let name = env::args().nth(2).unwrap();
    let leader = leader().unwrap();
    let (_, prepare) = REPLACEMENTS.iter().find(|entry| entry.0 == name).unwrap();
    let mut command = this_program()?;
    command.arg(REPORT);
    prepare(&mut command, leader);
    let error = command.exec();
    println!("{}: {}", describe(&error), place()?);
    Ok(())
}

fn this_program() -> io::Result<Command> {
    Ok(Command::new(env::current_exe()?))
}

/// Starts a process that stays until it is killed.
fn start_leader(prepare: fn(&mut Command) -> &mut Command) -> io::Result<Child> {
    let mut command = this_program()?;
    command
        .arg(HOLD)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let mut child = prepare(&mut command).spawn()?;
    child.stdout.as_mut().unwrap().read_exact(&mut [0])?;
    Ok(child)
}

fn finish(mut leader: Child) -> io::Result<()> {
    leader.kill()?;
    leader.wait()?;
    no_children();
    Ok(())
}

fn show(name: &str, command: &mut Command) {
    let output = match command.output() {
        Ok(output) => output,
        Err(error) => return println!("{name}: {}", describe(&error)),
    };
    assert!(output.status.success(), "{name}: {output:?}");
    print!("{name}: {}", String::from_utf8(output.stdout).unwrap());
}

fn spawn(name: &str, prepare: impl FnOnce(&mut Command) -> &mut Command) -> io::Result<()> {
    let mut command = this_program()?;
    prepare(command.arg(REPORT));
    show(&format!("spawn, {name}"), &mut command);
    Ok(())
}

fn alone() -> io::Result<()> {
    spawn("nothing", |command| command)?;
    spawn("own group", |command| command.process_group(0))?;
    spawn("session", |command| command.setsid(true))?;
    spawn("session taken back", |command| {
        command.setsid(true).setsid(false)
    })?;
    spawn("own group and session", |command| {
        command.process_group(0).setsid(true)
    })?;
    spawn("no such group", |command| {
        command.process_group(NO_SUCH_GROUP)
    })?;
    spawn("negative group", |command| command.process_group(-1))?;
    spawn("own group, missing directory", |command| {
        command.process_group(0).current_dir("missing")
    })?;
    show(
        "spawn, own group, missing program",
        Command::new("./missing").process_group(0),
    );
    show(
        "spawn, session, missing program",
        Command::new("./missing").setsid(true),
    );
    no_children();
    Ok(())
}

fn together() -> io::Result<()> {
    let prepared: [(&str, fn(&mut Command) -> &mut Command); 2] = [
        ("own group", |command| command.process_group(0)),
        ("session", |command| command.setsid(true)),
    ];
    for (name, prepare) in prepared {
        let mut command = Command::new(TOOL);
        command
            .arg(REPORT)
            .current_dir(DIRECTORY)
            .env("PATH", ".")
            .env(VALUE, "command")
            .stdin(File::open(INPUT)?)
            .stdout(File::create(OUTPUT)?);
        assert!(prepare(&mut command).status()?.success(), "{name}");
        print!(
            "spawn, {name} and the rest: {}",
            fs::read_to_string(OUTPUT)?
        );
    }
    no_children();
    Ok(())
}

fn joined() -> io::Result<()> {
    let leader = start_leader(|command| command.process_group(0))?;
    let group = leader.id() as libc::pid_t;
    spawn("joined group", |command| {
        command.process_group(group).arg(group.to_string())
    })?;
    spawn("joined group and session", |command| {
        command.process_group(group).setsid(true)
    })?;
    for (name, _) in REPLACEMENTS {
        let mut command = this_program()?;
        command.args([REPLACE, name, &group.to_string()]);
        show(&format!("exec, {name}"), &mut command);
    }
    finish(leader)?;

    let leader = start_leader(|command| command.setsid(true))?;
    let group = leader.id() as libc::pid_t;
    spawn("group of another session", |command| {
        command.process_group(group)
    })?;
    finish(leader)
}

fn hold() -> io::Result<()> {
    io::stdout().write_all(b"!")?;
    io::stdout().flush()?;
    io::stdin().read_exact(&mut [0])
}

fn no_children() {
    // SAFETY: a null status is allowed. No child may be waitable here.
    assert_eq!(
        unsafe { libc::waitpid(-1, ptr::null_mut(), libc::WNOHANG) },
        -1
    );
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::ECHILD)
    );
}

fn check() -> io::Result<()> {
    fs::create_dir(DIRECTORY)?;
    fs::write(INPUT, "input")?;
    symlink(env::current_exe()?, Path::new(DIRECTORY).join(TOOL))?;
    alone()?;
    together()?;
    joined()
}

fn main() -> io::Result<()> {
    match env::args().nth(1).as_deref() {
        None => check(),
        Some(REPORT) => report(),
        Some(REPLACE) => replace(),
        Some(HOLD) => hold(),
        Some(mode) => panic!("unexpected child mode {mode}"),
    }
}
