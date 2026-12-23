/* `sigqueue`: a signal that brings a value. */
#include "nobody.h"
#include <signal.h>
#include <sys/signalfd.h>

static volatile sig_atomic_t runs;
static volatile sig_atomic_t last_value, last_is_queued, last_is_own;
static void record(int signal, siginfo_t *info, void *context) {
  runs++;
  last_value = info->si_value.sival_int;
  last_is_queued = info->si_code == SI_QUEUE;
  last_is_own = info->si_pid == getpid();
}
static int queue(pid_t pid, int signal, int value) {
  union sigval sent = {.sival_int = value};
  return sigqueue(pid, signal, sent);
}
static void try(const char *what, pid_t pid, int signal) {
  int result = queue(pid, signal, 1);
  printf("%s: %s\n", what, result == 0 ? "sent" : error_name(errno));
}
static void take(const char *what, int signal) {
  sigset_t set = set_of(signal);
  struct timespec none = {0, 0};
  siginfo_t info;
  memset(&info, 0, sizeof info);
  int result = sigtimedwait(&set, &info, &none);
  if (result < 0) printf("%s: %s\n", what, error_name(errno));
  else if (info.si_code == SI_QUEUE) printf("%s: %d with %d, its own %d\n", what, result, info.si_int, info.si_pid == getpid());
  else printf("%s: %d without a value\n", what, result);
}
static void block(int signal) {
  sigset_t set = set_of(signal);
  sigprocmask(SIG_BLOCK, &set, NULL);
}

/* A value can be a pointer, and names the user who sent it. */
static void a_pointer(volatile void *sent) {
  union sigval value = {.sival_ptr = (void *)sent};
  sigset_t set = set_of(SIGUSR1);
  siginfo_t info;
  sigqueue(getpid(), SIGUSR1, value);
  sigwaitinfo(&set, &info);
  printf("a pointer arrives: %d, its user %d\n", info.si_ptr == sent, info.si_uid == getuid());
}

static void after_exec(void) {
  puts("in the new program");
  printf("pending %d\n", is_pending(SIGUSR2));
  take("it is", SIGUSR2);
}
static void exec_with_one(char *name) {
  block(SIGUSR2);
  queue(getpid(), SIGUSR2, 8);
  char *next[] = {path_of(name), "after", NULL};
  execv(next[0], next);
}

int main(int count, char **args) {
  begin();
  if (count > 1) {
    if (strcmp(args[1], "after") == 0) after_exec();
    else exec_with_one(args[0]);
    return 0;
  }
  try("nothing to itself", getpid(), 0);
  try("nothing to nobody", nobody(), 0);
  try("its group", 0, SIGUSR1);
  try("everybody", -1, SIGUSR1);
  try("a group", -getpid(), SIGUSR1);
  try("a wrong signal to its group", 0, 65);
  try("a wrong signal", getpid(), 65);

  struct sigaction action = {.sa_sigaction = record, .sa_flags = SA_SIGINFO};
  sigemptyset(&action.sa_mask);
  sigaction(SIGUSR1, &action, NULL);
  queue(getpid(), SIGUSR1, 77);
  printf("a handler gets %d, queued %d, its own %d\n", (int)last_value, (int)last_is_queued, (int)last_is_own);
  signal(SIGUSR1, SIG_DFL);

  block(SIGUSR1);
  queue(getpid(), SIGUSR1, 1);
  queue(getpid(), SIGUSR1, 2);
  take("the first one stays", SIGUSR1);
  take("and the second is dropped", SIGUSR1);
  kill(getpid(), SIGUSR1);
  take("kill", SIGUSR1);
  queue(getpid(), SIGUSR1, 3);
  signal(SIGUSR1, SIG_IGN);
  signal(SIGUSR1, SIG_DFL);
  take("ignoring it drops the value", SIGUSR1);
  queue(getpid(), SIGUSR1, 4);
  take("the next one has its own", SIGUSR1);

  block(40);
  queue(getpid(), 40, 8);
  signal(40, SIG_IGN);
  printf("40 is ignored: pending %d, ", is_pending(40));
  signal(40, SIG_DFL);
  queue(getpid(), 40, -9);
  take("the next one", 40);
  a_pointer(&runs);

  block(SIGUSR2);
  sigset_t set = set_of(SIGUSR2);
  int fd = signalfd(-1, &set, SFD_NONBLOCK);
  struct signalfd_siginfo record;
  queue(getpid(), SIGUSR2, -5);
  ssize_t size = read(fd, &record, sizeof record);
  printf("signalfd: whole %d, %d with %d, queued %d, its own %d, its user %d\n", size == sizeof record,
         (int)record.ssi_signo, (int)record.ssi_int, record.ssi_code == SI_QUEUE, record.ssi_pid == (unsigned)getpid(),
         record.ssi_uid == getuid());
  printf("its pointer has the same bits: %d, pending after it %d\n", (uint32_t)record.ssi_ptr == (uint32_t)-5,
         is_pending(SIGUSR2));
  close(fd);

  int heard[2];
  pipe(heard);
  pid_t child = checked(fork());
  if (child == 0) {
    sigset_t wanted = set_of(SIGUSR1);
    siginfo_t info;
    sigwaitinfo(&wanted, &info);
    printf("a child gets %d, from its parent %d\n", info.si_int, info.si_pid == getppid());
    tell(heard[1], 'h');
    sigprocmask(SIG_UNBLOCK, &wanted, NULL);
    pause();
    _exit(0);
  }
  queue(child, SIGUSR1, 6);
  hear(heard[0]);
  queue(child, SIGTERM, 7);
  puts(news_of(child));

  return 0;
}
