/* What reaches a program through `execve` and `posix_spawn`. It prints the same on Linux. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
static char *self;
/* No memory is mapped there, on Linux or in a program that may use 2 GiB. */
#define NOWHERE ((void *)(uintptr_t)0xfffffff0u)

static void say(const char *what, int error) {
  printf("%s: %s\n", what,
         error == 0 ? "ok" : error == EFAULT ? "EFAULT" : error == E2BIG ? "E2BIG" : error == ENOENT ? "ENOENT"
         : error == EACCES ? "EACCES" : error == ELOOP ? "ELOOP" : error == ENOEXEC ? "ENOEXEC"
         : error == ENAMETOOLONG ? "ENAMETOOLONG" : error == ENOTDIR ? "ENOTDIR" : error == EBADF ? "EBADF" : strerror(error));
  fflush(stdout);
}
static void show_string(const char *s) {
  for (const unsigned char *at = (const unsigned char *)s; *at; at++)
    if (*at < 32 || *at > 126) printf("\\x%02x", *at);
    else putchar(*at);
}
static int show(int argc, char **argv) {
  printf("%d", argc);
  for (int i = 0; i < argc; i++) {
    printf(" [");
    show_string(argv[i]);
    printf("]");
  }
  printf(" |");
  for (char **entry = environ; *entry; entry++) {
    printf(" ");
    show_string(*entry);
  }
  printf("\n");
  return 0;
}
/* Count long lists instead of printing them. */
static int sum(int argc, char **argv) {
  unsigned long bytes = 0, hash = 5381, entries = 0;
  for (int i = 0; i < argc; i++)
    for (char *at = argv[i]; *at; at++, bytes++) hash = (hash * 33 + (unsigned char)*at) & 0xffffffff;
  for (char **entry = environ; *entry; entry++, entries++) bytes += strlen(*entry);
  printf("%d arguments, %lu entries, %lu bytes, hash %lu\n", argc, entries, bytes, hash);
  return 0;
}

static int run(char *path, char **argv, char **envp) {
  fflush(stdout);
  pid_t pid = fork();
  if (pid == 0) {
    execve(path, argv, envp);
    say("execve", errno);
    _exit(1);
  }
  int status;
  waitpid(pid, &status, 0);
  return WEXITSTATUS(status);
}
static int start(const posix_spawn_file_actions_t *actions, const posix_spawnattr_t *attributes, char *path, char **argv, char **envp) {
  fflush(stdout);
  pid_t pid;
  int error = posix_spawn(&pid, path, actions, attributes, argv, envp);
  if (error == 0) waitpid(pid, NULL, 0);
  return error;
}

static int bytes(void) {
  char *argv[] = {"name", "show", "", "two words", "\"q\\", "tab\there", "\xff\x80\xc3", "caf\xc3\xa9", "", NULL};
  char *envp[] = {"B=1", "A=2", "B=3", "no equals", "=x", "A=", "C=\xfe\n", NULL};
  char *none[] = {NULL};
  run(self, argv, envp);
  say("spawn", start(NULL, NULL, self, argv, envp));
  run(self, argv, none);
  return 0;
}
static int bad(void) {
  char *argv[] = {"name", "show", NULL}, *envp[] = {NULL};
  char *wild[] = {"name", NOWHERE, NULL};
  run(NOWHERE, argv, envp);
  run(self, NOWHERE, envp);
  run(self, argv, NOWHERE);
  run(self, wild, envp);
  run(self, argv, wild);
  run("", argv, envp);
  run("/nowhere", argv, envp);
  run("/dev", argv, envp);
  char *longest = malloc(5000);
  memset(longest, 'a', 4999);
  longest[4999] = 0;
  run(longest, argv, envp);
  say("spawn list", start(NULL, NULL, self, NOWHERE, envp));
  say("spawn string", start(NULL, NULL, self, wild, envp));
  say("spawn nothing", start(NULL, NULL, "/nowhere", argv, envp));
  return run(self, argv, envp);
}
/* `count` arguments of `size` bytes. */
static int many(int count, int size) {
  char **argv = calloc((size_t)count + 3, sizeof *argv), *envp[] = {"A=1", NULL};
  argv[0] = "name";
  argv[1] = "sum";
  for (int i = 0; i < count; i++) {
    argv[i + 2] = malloc((size_t)size + 1);
    memset(argv[i + 2], 'a' + i % 26, (size_t)size);
    argv[i + 2][size] = 0;
  }
  run(self, argv, envp);
  say("spawn", start(NULL, NULL, self, argv, envp));
  return 0;
}

static int state(void) {
  char where[256];
  printf("in %s, open", getcwd(where, sizeof where));
  for (int fd = 0; fd < 20; fd++)
    if (fcntl(fd, F_GETFD) >= 0) printf(" %d", fd);
  sigset_t mask;
  sigprocmask(SIG_SETMASK, NULL, &mask);
  printf(", blocked");
  for (int signal = 1; signal < 32; signal++)
    if (sigismember(&mask, signal)) printf(" %d", signal);
  printf(", ignored");
  for (int signal = 1; signal < 32; signal++) {
    struct sigaction action;
    if (sigaction(signal, NULL, &action) == 0 && action.sa_handler == SIG_IGN) printf(" %d", signal);
  }
  printf("\n");
  return 0;
}
static int actions(void) {
  char *argv[] = {"name", "state", NULL}, *envp[] = {NULL};
  posix_spawn_file_actions_t list;
  posix_spawnattr_t attributes;
  sigset_t set;
  mkdir("inner", 0755);
  for (int fd = 3; fd < 20; fd++) close(fd);
  signal(SIGUSR1, SIG_IGN);
  signal(SIGUSR2, SIG_IGN);

  posix_spawn_file_actions_init(&list);
  posix_spawn_file_actions_addopen(&list, 7, "in one", O_WRONLY | O_CREAT | O_TRUNC, 0600);
  posix_spawn_file_actions_adddup2(&list, 7, 9);
  posix_spawn_file_actions_adddup2(&list, 1, 5);
  posix_spawn_file_actions_addclose(&list, 7);
  posix_spawn_file_actions_addchdir_np(&list, "inner");
  posix_spawn_file_actions_addopen(&list, 8, "here", O_WRONLY | O_CREAT, 0600);
  posix_spawnattr_init(&attributes);
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  posix_spawnattr_setsigdefault(&attributes, &set);
  sigaddset(&set, SIGTERM);
  posix_spawnattr_setsigmask(&attributes, &set);
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK);
  say("all", start(&list, &attributes, self, argv, envp));
  say("made", access("in one", F_OK) || access("inner/here", F_OK) ? errno : 0);

  /* The same calls leave the parent and the next child alone. */
  say("none", start(NULL, NULL, self, argv, envp));
  posix_spawn_file_actions_destroy(&list);
  posix_spawn_file_actions_init(&list);
  posix_spawn_file_actions_adddup2(&list, 15, 3);
  say("bad descriptor", start(&list, NULL, self, argv, envp));
  posix_spawn_file_actions_destroy(&list);
  posix_spawn_file_actions_init(&list);
  posix_spawn_file_actions_addopen(&list, 3, "no/such", O_RDONLY, 0);
  say("no file", start(&list, NULL, self, argv, envp));

  int inner = open("inner", O_RDONLY | O_DIRECTORY);
  dup2(inner, 12);
  posix_spawn_file_actions_destroy(&list);
  posix_spawn_file_actions_init(&list);
  posix_spawn_file_actions_addfchdir_np(&list, inner);
  posix_spawn_file_actions_addclosefrom_np(&list, 3);
  say("directory", start(&list, NULL, self, argv, envp));
  return 0;
}

static void write_file(const char *path, const char *text, mode_t mode) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0755);
  if (write(fd, text, strlen(text)) < 0) say("write", errno);
  close(fd);
  chmod(path, mode);
}
static int look(const char *path, const char *name) {
  char *argv[] = {"name", "first", NULL}, *envp[] = {"A=1", NULL};
  pid_t pid;
  setenv("PATH", path, 1);
  fflush(stdout);
  int error = posix_spawnp(&pid, name, NULL, NULL, argv, envp);
  if (error == 0) waitpid(pid, NULL, 0);
  return error;
}
static int search(void) {
  char line[600];
  mkdir("a", 0755);
  mkdir("b", 0755);
  mkdir("a/dir", 0755);
  snprintf(line, sizeof line, "#!%s show\n", self);
  write_file("a/tool", line, 0644);
  write_file("a/only", line, 0644);
  write_file("b/tool", line, 0755);
  write_file("b/dir", line, 0755);
  say("second", look("a:nowhere:b", "tool"));
  say("empty entry", look("a:", "b/tool"));
  say("denied", look("a:nowhere", "only"));
  say("missing", look("a:b", "nothing"));
  say("a directory first", look("a:b", "dir"));
  say("not a path", look("a/tool:b", "tool"));
  return chdir("b") || look("", "tool");
}
static int scripts(void) {
  char line[600], *argv[] = {"ignored", "one", "", "\xff", NULL}, *envp[] = {"A=1", "A=2", NULL};
  snprintf(line, sizeof line, "#!%s show\nnever read\n", self);
  write_file("plain", line, 0755);
  run("./plain", argv, envp);
  say("spawn", start(NULL, NULL, "./plain", argv, envp));
  snprintf(line, sizeof line, "#! \t%s   show", self);
  write_file("caf\xc3\xa9 \xff", line, 0755);
  run("./caf\xc3\xa9 \xff", argv, envp);
  write_file("outer", "#!./plain a  b \t\n", 0755);
  run("./outer", argv, envp);
  write_file("circle", "#!./circle\n", 0755);
  run("./circle", argv, envp);
  say("spawn circle", start(NULL, NULL, "./circle", argv, envp));
  write_file("lost", "#!./nothing\n", 0755);
  run("./lost", argv, envp);
  write_file("empty", "#!\n", 0755);
  run("./empty", argv, envp);
  write_file("words", "just words\n", 0755);
  run("./words", argv, envp);
  char *none[] = {NULL};
  run("./plain", none, envp);
  return 0;
}

static char text[] = "as it was";
static volatile sig_atomic_t calling;
static void scribble(int signal) {
  (void)signal;
  if (calling) memset(text, '!', sizeof text - 1);
}
/* Children end while `execve` waits for a program that was never run before. Their parent's handler changes the
   argument that it was given. */
static int changing(char *program) {
  signal(SIGCHLD, scribble);
  for (int i = 0; i < 12; i++) {
    if (fork() > 0) continue;
    struct timespec moment = {0, i * 1000000L};
    nanosleep(&moment, NULL);
    _exit(0);
  }
  char *argv[] = {"name", "show", text, NULL}, *envp[] = {NULL};
  calling = 1;
  execve(program, argv, envp);
  say("execve", errno);
  return 1;
}

/* The child: where it is, and whether this terminal is its own. */
static int place(int asked) {
  pid_t group = getpgrp(), session = getsid(0);
  printf("group %s, session %s", group == getpid() ? "of its own" : group == asked ? "asked for" : "inherited",
         session == getpid() ? "of its own" : "inherited");
  printf(", terminal %s\n", tcgetpgrp(0) == group ? "of its own" : "of others");
  return 0;
}
static void starts_at(const char *what, short flags, pid_t group, pid_t asked, char *terminal, int more) {
  char number[16];
  char *argv[] = {"name", "place", number, NULL}, *envp[] = {NULL};
  posix_spawn_file_actions_t list;
  posix_spawnattr_t attributes;
  snprintf(number, sizeof number, "%d", asked);
  posix_spawnattr_init(&attributes);
  posix_spawnattr_setflags(&attributes, flags);
  posix_spawnattr_setpgroup(&attributes, group);
  posix_spawn_file_actions_init(&list);
  posix_spawn_file_actions_addopen(&list, 0, terminal, O_RDWR | more, 0);
  printf("%s: ", what);
  int error = start(&list, &attributes, self, argv, envp);
  if (error) printf("%s\n", error == EPERM ? "EPERM" : error == EINVAL ? "EINVAL" : strerror(error));
  posix_spawn_file_actions_destroy(&list);
}
static int places(void) {
  enum { GROUP = POSIX_SPAWN_SETPGROUP, SESSION = POSIX_SPAWN_SETSID };
  int master = posix_openpt(O_RDWR | O_NOCTTY), hold[2];
  if (master < 0 || grantpt(master) || unlockpt(master) || pipe(hold)) return 1;
  char *terminal = ptsname(master), byte;
  pid_t other = fork();
  if (other == 0) {
    close(hold[1]);
    read(hold[0], &byte, 1);
    _exit(0);
  }
  setpgid(other, other);
  pid_t gone = fork();
  if (gone == 0) _exit(0);
  waitpid(gone, NULL, 0);
  starts_at("nothing asked", 0, other, other, terminal, O_NOCTTY);
  starts_at("a group of its own", GROUP, 0, other, terminal, O_NOCTTY);
  starts_at("the group of another child", GROUP, other, other, terminal, O_NOCTTY);
  starts_at("a session, and the terminal it opens", SESSION, 0, other, terminal, 0);
  starts_at("a session without the terminal", SESSION, 0, other, terminal, O_NOCTTY);
  starts_at("ids reset", POSIX_SPAWN_RESETIDS, 0, other, terminal, O_NOCTTY);
  starts_at("a group that is gone", GROUP, gone, other, terminal, O_NOCTTY);
  starts_at("a negative group", GROUP, -1, other, terminal, O_NOCTTY);
  starts_at("both", GROUP | SESSION, 0, other, terminal, O_NOCTTY);
  close(hold[1]);
  waitpid(other, NULL, 0);
  printf("children left: %s\n", waitpid(-1, NULL, WNOHANG) < 0 && errno == ECHILD ? "none" : "some");
  return 0;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  if (!strcmp(what, "show")) return show(argc, argv);
  if (!strcmp(what, "sum")) return sum(argc, argv);
  if (!strcmp(what, "state")) return state();
  if (!strcmp(what, "place")) return place(atoi(argv[2]));
  self = getenv("EXECS_SELF");
  if (!self) self = "/usr/bin/execs";
  if (!strcmp(what, "bytes")) return bytes();
  if (!strcmp(what, "bad")) return bad();
  if (!strcmp(what, "many")) return many(atoi(argv[2]), atoi(argv[3]));
  if (!strcmp(what, "actions")) return actions();
  if (!strcmp(what, "places")) return places();
  if (!strcmp(what, "search")) return search();
  if (!strcmp(what, "scripts")) return scripts();
  if (!strcmp(what, "changing")) return changing(argv[2]);
  return 64;
}
