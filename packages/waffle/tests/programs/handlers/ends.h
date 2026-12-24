/*
 * A handler that doesn't come back: it traps, runs out of stack or ends the program, while a call waits.
 * Include `sockets/common.h` first.
 */
#include <poll.h>
#include <signal.h>

enum { STATUS = 77, TOO_DEEP = 1 << 28 };
static int line[2], empty[2];

static void traps(void) { __builtin_trap(); }
/* No compiler can know what it calls, so none can make a loop of it. There is no room for so many calls. */
static int deeper(int before);
static int (*volatile next)(int) = deeper;
static int deeper(int before) { return before == TOO_DEEP ? 0 : next(before + 1) + 1; }
static void overflows(void) { next(0); }
static void exits(void) { _exit(STATUS); }
static void (*ending)(void);
static void on_signal(int signal) {
  write(line[1], "h", 1);
  ending();
}

/* The signal waits already, and only this call lets it in. */
static void in_ppoll(void) {
  sigset_t all, none;
  sigfillset(&all);
  sigemptyset(&none);
  sigprocmask(SIG_SETMASK, &all, NULL);
  raise(SIGUSR1);
  struct pollfd nothing = {.fd = empty[0], .events = POLLIN};
  ppoll(&nothing, 1, NULL, &none);
}
static void in_read(void) {
  char what;
  tell(line[1], 'b');
  read(empty[0], &what, 1);
}
static void nowhere_else(void) { ending(); }

static int status_of(void (*wait)(void)) {
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    signal(SIGUSR1, on_signal);
    wait();
    _exit(0);
  }
  if (wait != nowhere_else) {
    char first = hear(line[0]);
    if (first == 'b') {
      rest(AT_REST_MS);
      send_to(child, SIGUSR1);
      first = hear(line[0]);
    }
    if (first != 'h') give_up("the handler didn't run");
  }
  int status = 0;
  must(waitpid(child, &status, 0), "waitpid");
  return status;
}
static void tell_of(const char *how, void (*wait)(void)) {
  static const struct {
    const char *name;
    void (*work)(void);
  } endings[] = {{"trap", traps}, {"overflow", overflows}, {"exit", exits}};
  must(pipe(line), "pipe");
  must(pipe(empty), "pipe");
  for (size_t at = 0; at < sizeof endings / sizeof *endings; at++) {
    if (strcmp(how, endings[at].name) != 0) continue;
    ending = endings[at].work;
    int plain = status_of(nowhere_else), status = status_of(wait);
    int is_right = status != 0;
    if (ending == overflows) is_right = WIFSIGNALED(status) && WTERMSIG(status) == SIGSEGV;
    if (ending == exits) is_right = WIFEXITED(status) && WEXITSTATUS(status) == STATUS;
    printf("%s: it ends so: %d, and as without a wait: %d\n", how, is_right, status == plain);
  }
}
