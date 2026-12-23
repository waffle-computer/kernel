/* What holds between a program that calls `vfork` and its child. It prints the same on Linux. */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { NAP_MS = 40, LONG_MS = 20000, MISSING = 127, FRAME = 3000, ROUNDS = 300, BLOCK = 3 << 20, FILLED = 0x5a };
static char *self;

static void nap(int ms) {
  struct timespec time = {ms / 1000, (ms % 1000) * 1000000L};
  nanosleep(&time, NULL);
}
/* Straight to the descriptor, because a child shares the buffers of `stdout` too. */
static void say(const char *text) {
  if (write(STDOUT_FILENO, text, strlen(text)) < 0) _exit(1);
}
static int ended(pid_t pid) {
  int status = -1;
  while (waitpid(pid, &status, 0) < 0)
    if (errno != EINTR) return -1;
  return WIFSIGNALED(status) ? -WTERMSIG(status) : WEXITSTATUS(status);
}
static void become(char *what) {
  char *argv[] = {"vforks", what, NULL};
  execv(self, argv);
}
/* Needs `depth` frames on the stack in linear memory, and overwrites them. */
__attribute__((noinline)) static unsigned dig(int depth) {
  volatile unsigned char frame[FRAME];
  for (int i = 0; i < FRAME; i++)
    frame[i] = (unsigned char)(depth + i);
  unsigned below = depth > 0 ? dig(depth - 1) : 0;
  for (int i = 0; i < FRAME; i++)
    below += frame[i];
  return below;
}

/* The child changes a variable, allocates, and overwrites the stack. The parent sees all but the last. */
static int shares(void) {
  static volatile int seen;
  static char *volatile block;
  volatile unsigned char mine[FRAME];
  for (int i = 0; i < FRAME; i++)
    mine[i] = FILLED;
  pid_t pid = vfork();
  if (pid == 0) {
    seen = (int)dig(20) != 0;
    block = malloc(BLOCK);
    memset(block, FILLED, BLOCK);
    _exit(3);
  }
  int kept = 1, there = 1;
  for (int i = 0; i < FRAME; i++)
    kept &= mine[i] == FILLED;
  for (int i = 0; i < BLOCK; i++)
    there &= block[i] == FILLED;
  free(block);
  printf("variable %d, block %s, stack %s, status %d\n", seen, there ? "there" : "lost", kept ? "kept" : "changed", ended(pid));
  return 0;
}
/* The parent does not go on while the child waits, but does while what the child became runs. */
static int waits(void) {
  int told[2];
  if (pipe(told)) return 1;
  pid_t pid = vfork();
  if (pid == 0) {
    nap(NAP_MS);
    say("child\n");
    dup2(told[0], STDIN_FILENO);
    become("told");
    _exit(MISSING);
  }
  say("parent\n");
  if (write(told[1], "x", 1) != 1) return 1;
  printf("status %d\n", ended(pid));
  return 0;
}
static int fails(void) {
  pid_t pid = vfork();
  if (pid == 0) {
    char *argv[] = {"nothing", NULL};
    execv("/nothing/here", argv);
    _exit(MISSING);
  }
  printf("%s, status %d\n", errno == ENOENT ? "ENOENT" : "another error", ended(pid));
  return 0;
}
/* A third process ends the child, which would wait for long. */
static int killed(int signal) {
  int told[2];
  if (pipe(told)) return 1;
  pid_t killer = fork();
  if (killer == 0) {
    pid_t victim;
    if (read(told[0], &victim, sizeof victim) != sizeof victim) _exit(1);
    nap(NAP_MS);
    _exit(kill(victim, signal) != 0);
  }
  pid_t pid = vfork();
  if (pid == 0) {
    pid_t me = getpid();
    if (write(told[1], &me, sizeof me) != sizeof me) _exit(1);
    nap(LONG_MS);
    _exit(0);
  }
  int child = ended(pid);
  printf("child %d, killer %d\n", child, ended(killer));
  return 0;
}
/* The parent is killed while its child has its memory. The child goes on, and so does whoever waits for the parent. */
static int orphan(void) {
  int data[2];
  if (pipe(data)) return 1;
  pid_t parent = fork();
  if (parent == 0) {
    pid_t me = getpid();
    pid_t pid = vfork();
    if (pid == 0) {
      kill(me, SIGKILL);
      nap(NAP_MS);
      _exit(write(data[1], "alive", 5) != 5);
    }
    _exit(9);
  }
  close(data[1]);
  int status = ended(parent);
  char text[8] = "";
  ssize_t n = read(data[0], text, sizeof text - 1);
  printf("parent %d, child %s, then %zd\n", status, n > 0 ? text : "silent", read(data[0], text, 1));
  return 0;
}
static volatile sig_atomic_t calls;
static volatile pid_t handler;
static void on_signal(int signal) {
  (void)signal;
  calls++;
  handler = getpid();
}
/* A signal for the parent comes while it cannot run. Its handler runs once, in the parent. */
static int signals(void) {
  struct sigaction action = {.sa_handler = on_signal};
  sigaction(SIGUSR1, &action, NULL);
  static volatile int before;
  pid_t me = getpid();
  pid_t pid = vfork();
  if (pid == 0) {
    kill(me, SIGUSR1);
    nap(NAP_MS);
    before = calls;
    _exit(0);
  }
  int status = ended(pid);
  printf("%d before, %d after, in the %s, status %d\n", before, (int)calls, handler == me ? "parent" : "child", status);
  return 0;
}
/* A child that forks and vforks itself. */
static int nested(void) {
  pid_t pid = vfork();
  if (pid == 0) {
    pid_t inner = vfork();
    if (inner == 0) {
      become("late");
      _exit(MISSING);
    }
    int first = ended(inner);
    pid_t copy = fork();
    if (copy == 0) {
      nap(NAP_MS);
      _exit(5);
    }
    _exit(first * 10 + ended(copy));
  }
  printf("status %d\n", ended(pid));
  return 0;
}
static int many(void) {
  int sum = 0;
  for (int i = 0; i < ROUNDS; i++) {
    pid_t pid = vfork();
    if (pid == 0) _exit(i % 7);
    if (pid < 0) return 1;
    sum += ended(pid) == i % 7;
  }
  printf("%d of %d\n", sum, ROUNDS);
  return 0;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  self = getenv("VFORKS_SELF") ? getenv("VFORKS_SELF") : "/usr/bin/vforks";
  if (!strcmp(what, "told")) {
    char byte;
    if (read(STDIN_FILENO, &byte, 1) != 1) return 1;
    say("late\n");
    return 2;
  }
  if (!strcmp(what, "late")) {
    nap(NAP_MS);
    say("late\n");
    return 2;
  }
  if (!strcmp(what, "shares")) return shares();
  if (!strcmp(what, "waits")) return waits();
  if (!strcmp(what, "fails")) return fails();
  if (!strcmp(what, "killed")) return killed(SIGKILL);
  if (!strcmp(what, "ended")) return killed(SIGTERM);
  if (!strcmp(what, "orphan")) return orphan();
  if (!strcmp(what, "signals")) return signals();
  if (!strcmp(what, "nested")) return nested();
  if (!strcmp(what, "many")) return many();
  return 64;
}
