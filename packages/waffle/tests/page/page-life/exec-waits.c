/*
 * Runs another program whose file has not come yet, and does something in a signal handler meanwhile.
 *   exec-waits SIGNAL[,SIGNAL] restart|plain ACTION PATH [OTHER]
 * The signals are numbers. `restart` gives the handler SA_RESTART. The program at PATH gets the arguments `tool done`.
 * Without arguments it is the child that a handler starts, and only says that it runs.
 */
#include <errno.h>
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#define RETURNED 4
#define EXITED 5
#define JUMPED 6
#define NO_CHILD 7

static const char *action, *other;
static sigjmp_buf before;

static void say(const char *text) {
  if (write(STDOUT_FILENO, text, strlen(text)) < 0) _exit(NO_CHILD);
}
static int is(const char *name) { return strcmp(action, name) == 0; }
static void run(const char *path, const char *word) { execl(path, "tool", word, (char *)NULL); }

static void in_child(void) {
  pid_t child = fork();
  if (child < 0) _exit(NO_CHILD);
  if (child > 0) return;
  // The page sends its signals to the whole command, and this one is to outlive the signal that ends its parent.
  sigset_t ending;
  sigemptyset(&ending);
  sigaddset(&ending, SIGTERM);
  if (sigprocmask(SIG_BLOCK, &ending, NULL)) _exit(NO_CHILD);
  execl("/usr/bin/exec-waits", "exec-waits", (char *)NULL);
  _exit(NO_CHILD);
}
static void handler(int signal) {
  say(signal == SIGINT ? "interrupted\n" : "handled\n");
  if (is("nothing")) return;
  if (is("exits")) _exit(EXITED);
  if (is("jumps")) siglongjmp(before, 1);
  if (is("starts-child")) return in_child();
  // Only the first signal does it. Another one may come while this waits.
  static int is_inside;
  if (is_inside++) return;
  run(other, "other");
  say(errno == ENOENT ? "other: ENOENT\n" : errno == EINTR ? "other: EINTR\n" : "other: failed\n");
}
static int went_on(void) {
  // Whoever let go of the download can use the program as before.
  pid_t child = fork();
  if (child < 0) return NO_CHILD;
  if (child == 0) _exit(0);
  int status;
  while (waitpid(child, &status, 0) != child)
    if (errno != EINTR) return NO_CHILD;
  say("goes on\n");
  // The page looks at the download before this ends.
  for (;;) pause();
}
static int runs_as_child(void) {
  say("child runs\n");
  for (;;) pause();
}
int main(int argc, char **argv) {
  if (argc == 1) return runs_as_child();
  if (argc < 5) return NO_CHILD;
  struct sigaction act = {.sa_handler = handler};
  if (strcmp(argv[2], "restart") == 0) act.sa_flags = SA_RESTART;
  sigemptyset(&act.sa_mask);
  for (char *number = strtok(argv[1], ","); number; number = strtok(NULL, ","))
    if (sigaction(atoi(number), &act, NULL)) return NO_CHILD;
  action = argv[3];
  other = argc > 5 ? argv[5] : "";
  if (sigsetjmp(before, 1)) {
    say("jumped\n");
    return went_on();
  }
  run(argv[4], "done");
  say(errno == EINTR ? "EINTR\n" : errno == ENOENT ? "ENOENT\n" : "failed\n");
  return went_on();
}
