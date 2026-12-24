/* The names that `posix_spawn_file_actions_addopen` knows, and what the new program gets. */
#include "common.h"
#include <signal.h>
#include <spawn.h>
#include <sys/time.h>

extern char **environ;
static posix_spawn_file_actions_t actions;

static void fresh(void) { posix_spawn_file_actions_init(&actions); }
static void add_open(int fd, const char *path, int flags) {
  posix_spawn_file_actions_addopen(&actions, fd, path, flags, 0644);
}
/* Starts this program with a scene, and forgets the actions. */
static int start(const char *scene, char *argument, pid_t *child) {
  char *command[] = {"actions", (char *)scene, argument, NULL};
  int error = posix_spawn(child, path_of("actions"), &actions, NULL, command, environ);
  posix_spawn_file_actions_destroy(&actions);
  return error;
}
static void run(const char *what, const char *scene, char *argument) {
  pid_t child;
  int error = start(scene, argument, &child);
  if (error == 0) error = strcmp(end_of(child), "exited with 0") != 0 ? EIO : 0;
  printf("%s: %s\n", what, error_name(error));
}
static void nothing(char **args) { (void)args; }

static void in_usual(char **args) {
  (void)args;
  static char text[TEXT];
  dprintf(1, "this is lost");
  dprintf(2, "and this");
  printf("lost\n");
  dprintf(8, "5 has text: %d\n", read_all(5, text, sizeof text) > 0);
}
static void usual(char **args) {
  (void)args;
  close_others();
  fresh();
  posix_spawn_file_actions_adddup2(&actions, 1, 8);
  add_open(1, "/dev/null", O_WRONLY);
  posix_spawn_file_actions_adddup2(&actions, 1, 2);
  add_open(5, "/etc/hosts", O_RDONLY);
  run("the usual files", "in-usual", NULL);
}
static void errors(char **args) {
  (void)args;
  const struct {
    const char *what, *path;
    int flags;
  } wrong[] = {{"a device as a folder", "/dev/null", O_RDONLY | O_DIRECTORY},
               {"a device made anew", "/dev/null", O_WRONLY | O_CREAT | O_EXCL},
               {"a file of the system, to write", "/usr/bin/cat", O_WRONLY},
               {"nothing", "missing", O_RDONLY},
               {"a descriptor that isn't open", "/dev/fd/19", O_RDONLY}};
  for (size_t at = 0; at < sizeof wrong / sizeof *wrong; at++) {
    fresh();
    add_open(5, wrong[at].path, wrong[at].flags);
    run(wrong[at].what, "nothing", NULL);
  }
  fresh();
  add_open(5, "/dev/null", O_RDONLY);
  posix_spawn_file_actions_addfchdir_np(&actions, 5);
  run("into a device", "nothing", NULL);
}

static void in_names(char **args) {
  (void)args;
  printf("4 goes on with %c, ", hear(4));
  printf("5 begins at %c, 6 at %c, and 4 stays at %c\n", hear(5), hear(6), hear(4));
  if (write(7, "through /dev/stdout\n", 20) != 20) _exit(1);
}
static void names(char **args) {
  (void)args;
  close_others();
  write_path("letters", "abcdef", 0644);
  int fd = (int)must(open("letters", O_RDONLY), "open");
  if (fd != 4) must(dup2(fd, 4), "dup2"), close(fd);
  hear(4);
  /* Its stdout is a pipe of ours, because on Linux nobody can open a socket by its name, and it may be one. */
  static char text[TEXT];
  int line[2];
  two_ends(line);
  fresh();
  posix_spawn_file_actions_adddup2(&actions, line[1], 1);
  add_open(5, "/dev/fd/4", O_RDONLY);
  add_open(6, "/proc/self/fd/4", O_RDONLY);
  add_open(7, "/dev/stdout", O_WRONLY);
  run("names of descriptors", "in-names", NULL);
  close(line[1]);
  read_all(line[0], text, sizeof text);
  fputs(text, stdout);
}

static int size_of(const char *path) {
  struct stat about;
  return stat(path, &about) == 0 ? (int)about.st_size : -1;
}
static void emptied(char **args) {
  (void)args;
  close_others();
  write_path("file", "hello", 0644);
  int fd = (int)must(open("file", O_RDWR), "open");
  if (fd != 4) must(dup2(fd, 4), "dup2"), close(fd);
  const char *const paths[] = {"file", "/dev/fd/4", "/proc/self/fd/4"};
  for (int round = 0; round < 2; round++) {
    printf(round == 0 ? "it may be written\n" : "it may only be read\n");
    for (int at = 0; at < 3; at++) {
      must(pwrite(4, "hello", 5, 0), "pwrite");
      fresh();
      add_open(5, paths[at], O_RDONLY | O_TRUNC);
      run(paths[at], "nothing", NULL);
      printf("  size %d\n", size_of("file"));
    }
    must(chmod("file", 0444), "chmod");
  }
}

static int waits_not(int fd) { return (fcntl(fd, F_GETFL) & O_NONBLOCK) != 0; }
static void in_flags(char **args) {
  (void)args;
  fcntl(5, F_SETFL, fcntl(5, F_GETFL) | O_NONBLOCK);
  printf("set for 5: %d, its copy 6: %d, opened by itself 7: %d\n", waits_not(5), waits_not(6), waits_not(7));
}
static void flags(char **args) {
  (void)args;
  fresh();
  add_open(5, "/dev/null", O_RDONLY);
  posix_spawn_file_actions_adddup2(&actions, 5, 6);
  add_open(7, "/dev/null", O_RDONLY);
  run("copies and files of their own", "in-flags", NULL);
}

/* 3 is the lowest one that is free. A C library that has to move the file there could forget the mark. */
static void in_marks(char **args) {
  (void)args;
  printf("marked 3: %s, 9: %s\n", answer(fcntl(3, F_GETFD)), answer(fcntl(9, F_GETFD)));
}
static void marks(char **args) {
  (void)args;
  close_others();
  fresh();
  add_open(3, "/dev/null", O_RDONLY | O_CLOEXEC);
  add_open(9, "/dev/null", O_RDONLY);
  run("files that a spawn opens", "in-marks", NULL);
}

/* Named pipes: such an open waits for the other side. */

static void nobody_reads(char **args) {
  (void)args;
  must(mkfifo("pipe", 0600), "mkfifo");
  fresh();
  add_open(5, "pipe", O_WRONLY | O_NONBLOCK);
  run("a writer that doesn't wait", "nothing", NULL);
  fresh();
  add_open(5, "pipe", O_RDONLY | O_NONBLOCK);
  run("a reader that doesn't wait", "nothing", NULL);
}
static void in_meets(char **args) {
  (void)args;
  printf("0 reads %c\n", hear(0));
}
static volatile sig_atomic_t handled;
static void on_signal(int signal) {
  (void)signal;
  handled++;
}
static void meets(char **args) {
  int is_signalled = args[0] != NULL;
  close_others();
  must(mkfifo("pipe", 0600), "mkfifo");
  int before = (int)must(open("/dev/null", O_RDONLY), "open");
  pid_t writer = checked(fork());
  if (writer == 0) {
    /* The first action has run when this name is there. Then the pipe gets another name while somebody waits at it. */
    struct stat about;
    for (int waited = 0; waited < PATIENCE_MS && stat("once", &about) != 0; waited++) rest(1);
    rest(50);
    must(rename("pipe", "renamed"), "rename");
    int fd = (int)must(open("renamed", O_WRONLY), "open");
    tell(fd, 'x');
    _exit(0);
  }
  struct sigaction action = {.sa_handler = on_signal};
  sigaction(SIGALRM, &action, NULL);
  struct itimerval often = {{0, 5000}, {0, 5000}}, never = {0};
  fresh();
  add_open(9, "once", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC);
  add_open(before, "pipe", O_RDONLY);
  posix_spawn_file_actions_adddup2(&actions, before, 0);
  if (is_signalled) setitimer(ITIMER_REAL, &often, NULL);
  pid_t child;
  int error = start("in-meets", NULL, &child);
  setitimer(ITIMER_REAL, &never, NULL);
  /* The child may speak before the spawn has returned here, so this one speaks when the child has ended. */
  const char *end = error == 0 ? end_of(child) : "no child";
  printf("start: %s, %s\n", error_name(error), end);
  puts(end_of(writer));
  printf("the parent's %d is still open: %s, handlers ran: %d\n", before, answer(fcntl(before, F_GETFD)), handled > 0);
}

int main(int count, char **args) {
  (void)count;
  return play((const struct scene[]){{"nothing", nothing}, {"in-usual", in_usual}, {"usual", usual}, {"errors", errors},
                                     {"in-names", in_names}, {"names", names}, {"emptied", emptied}, {"in-flags", in_flags},
                                     {"flags", flags}, {"in-marks", in_marks}, {"marks", marks}, {"nobody-reads", nobody_reads}, {"in-meets", in_meets},
                                     {"meets", meets}, {0}},
              args);
}
