// One command per case, built from this source for Linux and for the private
// Preview 1 continuation profile. Only the original parent reports success.
#define _GNU_SOURCE
#include <stdint.h>
#include <string.h>
#include <sys/wait.h>
#include "libc-fixture.h"

static pid_t start_child(void) {
  pid_t pid = fork();
  check(pid >= 0, "fork");
  return pid;
}

static int reap(pid_t pid) {
  int status;
  pid_t result;
  do {
    result = waitpid(pid, &status, 0);
  } while (result < 0 && errno == EINTR);
  check(pid > 0 && result == pid, "waitpid returned wrong child");
  return status;
}

static void expect_exit(pid_t pid, int code) {
  int status = reap(pid);
  if (WIFEXITED(status) && WEXITSTATUS(status) == code)
    return;
  say("FAILED pid %d wait status %#x, expected exit %d\n", (int)pid, status, code);
  _exit(EXIT_FAILURE);
}

static void expect_bytes(int fd, const char *expected) {
  for (; *expected; expected++) {
    char byte;
    check(read(fd, &byte, 1) == 1 && byte == *expected, "unexpected byte");
  }
}

static void expect_eof(int fd) {
  char byte;
  check(read(fd, &byte, 1) == 0, "expected EOF");
}

static void pipe_compute(void) {
  int ends[2];
  check(pipe(ends) == 0, "compute pipe");
  pid_t parent = getpid();
  volatile size_t alphabet = 26; // Keep the computation live after optimization.
  pid_t pid = start_child();
  if (!pid) {
    check(close(ends[0]) == 0, "close child reader");
    check(getppid() == parent && getpid() != parent, "compute ancestry");
    char bytes[8];
    for (size_t i = 0; i < sizeof bytes; ++i)
      bytes[i] = 'a' + (i * i) % alphabet;
    check(write(ends[1], bytes, sizeof bytes) == sizeof bytes, "write result");
    _exit(37);
  }
  check(close(ends[1]) == 0, "close parent writer");
  expect_bytes(ends[0], "abejqzkx");
  expect_eof(ends[0]);
  check(close(ends[0]) == 0, "close compute pipe");
  expect_exit(pid, 37);
}

#include "continuation-fork-memory.h"
#include "continuation-fork-descriptors.h"
#include "continuation-fork-signals.h"
#include "continuation-fork-hooks.h"

enum activation { writes_once, killed, failed };

static void activate(enum activation outcome) {
  int ends[2];
  check(pipe(ends) == 0, "activation pipe");
  pid_t pid = start_child();
  if (!pid) {
    check(write(ends[1], "A", 1) == 1, "activation write");
    _exit(0);
  }
  check(close(ends[1]) == 0, "close parent writer");
  if (outcome == writes_once)
    expect_bytes(ends[0], "A");
  expect_eof(ends[0]);
  if (outcome == killed) {
    int status = reap(pid);
    check(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL, "expected SIGKILL");
    return;
  }
  expect_exit(pid, outcome == failed ? 126 : 0);
}

static void activate_once(void) { activate(writes_once); }

static void kill_boundary(void) {
  pid_t pid = start_child();
  if (!pid) {
    check(write(STDOUT_FILENO, "orphan\n", 7) == 7, "orphan write");
    _exit(0);
  }
  check(0, "parent survived kill boundary");
}

static volatile unsigned rewind_tag;

__attribute__((noinline)) static pid_t deep_rewind_fork(unsigned depth) {
  if (!depth)
    return start_child();
  unsigned saved = depth ^ rewind_tag;
  pid_t pid = deep_rewind_fork(depth - 1);
  check(saved == (depth ^ rewind_tag), "rewind frame");
  return pid;
}

static void rewind_sigint(void) {
  // Each rewound frame consumes 3 countdown ticks ($rewind + restore helper + pop),
  // so 3000 frames cross at least two ordinary 4096-tick fatal checkpoints before fork_resume.
  enum { depth = 3000 };
  pid_t pid = deep_rewind_fork(depth);
  if (!pid) {
    check(write(STDOUT_FILENO, "orphan\n", 7) == 7, "orphan write");
    _exit(0);
  }
  check(0, "parent survived live rewind SIGINT");
}

static const struct {
  const char *name;
  void (*run)(void);
} cases[] = {
    {"pipe-compute", pipe_compute},
    {"private-copy", private_copy},
    {"descendant", descendant},
    {"serial-32", serial_32},
    {"jump-both", jump_both},
    {"jump-then-fork", jump_then_fork},
    {"arena-growth", arena_growth},
    {"deep-replay", deep_replay},
    {"capacity", capacity},
    {"exec-and-exit", exec_and_exit},
    {"activate-once", activate_once},
    {"hooks", hooks},
    {"restart", blocked_restart},
    {"callback-raise", callback_raise},
    {"signals", signals},
    {"clean-child", clean_child},
    {"fd-table", fd_table},
    {"namespace", namespace_case},
    {"locks", locks},
    {"socket", inherited_socket},
    {"fifo", fifo_case},
    {"host-binding", host_binding},
    {"atfork-escape", atfork_escape},
    {"stale-ready", stale_ready},
    {"stopped-abort", stopped_abort},
    {"kill-boundary", kill_boundary},
    {"rewind-sigint", rewind_sigint},
};

static void run_option(const char *name, const char *option) {
  if (strcmp(name, "hooks") == 0) {
    register_hooks();
    if (strcmp(option, "ENOSYS") == 0)
      refused_fork(ENOSYS);
    else if (strcmp(option, "ENOMEM") == 0)
      refused_fork(ENOMEM);
    else if (strcmp(option, "EAGAIN") == 0)
      refused_fork(EAGAIN);
    else
      check(0, "invalid refusal");
    return;
  }
  if (strcmp(name, "group-cut") == 0) {
    int late = strcmp(option, "late") == 0;
    check(late || strcmp(option, "early") == 0, "invalid group cut");
    group_cut(late);
    return;
  }
  if (strcmp(name, "activate-once") == 0) {
    int failure = strcmp(option, "126") == 0;
    check(failure || strcmp(option, "SIGKILL") == 0, "invalid activation outcome");
    activate(failure ? failed : killed);
    return;
  }
  if (strcmp(name, "unsupported") == 0 && strcmp(option, "handler") == 0) {
    unsupported_handler();
    return;
  }
  check(strcmp(name, "restart") == 0 && strcmp(option, "deliverable") == 0,
        "unexpected case or argument");
  restart(1);
}

static void run_case(const char *name) {
  for (size_t i = 0; i < sizeof cases / sizeof cases[0]; ++i) {
    if (strcmp(name, cases[i].name) != 0)
      continue;
    cases[i].run();
    return;
  }
  say("FAILED unknown case %s\n", name);
  _exit(EXIT_FAILURE);
}

int main(int argc, char **argv) {
  check(argc >= 2, "expected a case name");
  executable = argv[0];
  if (strcmp(argv[1], successor) == 0 && (argc == 3 || argc == 5))
    exec_child(argv + 2);
  if (argc == 2)
    run_case(argv[1]);
  else {
    check(argc == 3, "unexpected argument count");
    run_option(argv[1], argv[2]);
  }
  say("%s ok\n", argv[1]);
  return 0;
}
