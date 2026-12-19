// exec of a program whose file is still being downloaded. The page writes one byte to stdin once a
// download began. It holds the first one until the guest let go of it, or until the guest reports
// that its signals came and did not end the wait. The file is this same program.
static const char later[] = "/bin/later";
static volatile sig_atomic_t interrupts;
static sigjmp_buf landed;

static void exec_later(void) { execl(later, later, scenario, (char *)NULL); }

static void report_signals(void) {
  int sent = open("/signalled", O_CREAT | O_WRONLY, 0600);
  check(sent >= 0 && !close(sent), "report the signals");
}

// The old program is still there, so its handler runs at once, long before the download ends.
static void on_unrelated(int sig) {
  if (sig == SIGCHLD && waitpid(-1, NULL, WNOHANG) <= 0) _exit(79);
  report_signals();
}

static void on_interrupt(int sig) {
  interrupts += sig == SIGINT;
  if (is("exec-wait-restart")) report_signals();
  if (is("exec-wait-jump")) siglongjmp(landed, 1);
  if (!is("exec-wait-exit")) return;
  say("%s ok\n", scenario);
  _exit(0);
}

static void handle(int sig, void (*handler)(int), int flags) {
  struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
  check(!sigemptyset(&action.sa_mask) && !sigaction(sig, &action, NULL), "install handler");
}

static void await_download(void) {
  char byte;
  check(read(STDIN_FILENO, &byte, 1) == 1, "download began");
}

static void exec_interrupted(void) {
  exec_later();
  check(errno == EINTR && interrupts == 1, "exec ends with EINTR after the handler");
}

// The interrupted exec left the program as it was, and the same exec works afterwards.
static void exec_unchanged(void) {
  int held = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  check(held >= 0, "open a close-on-exec descriptor");
  change_mask(1);
  pthread_t peer = create(waiting, &key);
  while (!atomic_load(&ready)) sched_yield();
  exec_interrupted();
  check(fcntl(held, F_GETFD) == FD_CLOEXEC, "descriptor keeps close-on-exec");
  verify_mask(1);
  struct sigaction current;
  check(!sigaction(SIGINT, NULL, &current) && current.sa_handler == on_interrupt, "handler stays");
  check(getpid() == original, "same process");
  atomic_store(&finish, 1);
  join(peer, &key);
  exec_later();
}

static void *exec_in_thread(void *arg) {
  exec_interrupted();
  exec_later();
  return arg;
}

// The signal is for the thread in exec, not for the process.
static void exec_second_thread(void) {
  pthread_t execer = create(exec_in_thread, &key);
  await_download();
  check(!pthread_kill(execer, SIGINT), "signal the thread");
  join(execer, NULL);
}

// As a shell's `job & exec program`: the job ends during the download. SIGCHLD has a handler
// without SA_RESTART, and the exec must not fail for it.
static void exec_with_job(void) {
  handle(SIGCHLD, on_unrelated, 0);
  pid_t pid = fork();
  if (!pid) {
    await_download();
    _exit(0);
  }
  check(pid > 0, "fork");
  exec_later();
}

static void *signal_often(void *arg) {
  // The thread in exec takes every one of them.
  sigset_t blocked;
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGURG);
  check(!pthread_sigmask(SIG_BLOCK, &blocked, NULL), "block SIGURG");
  for (;;) {
    check(!kill(original, SIGURG), "signal the process");
    usleep(1000);
  }
  return arg;
}

// Signals without SA_RESTART that come faster than an exec takes. On Linux they can neither fail an
// exec nor keep it from going ahead. The new program ignores SIGURG by default.
static void exec_signalled_often(void) {
  handle(SIGURG, on_unrelated, 0);
  create(signal_often, &key);
  exec_later();
}

static void exec_child(void) {
  if (is("exec-wait-child")) exec_interrupted();
  if (is("exec-wait-kept")) {
    sigset_t blocked;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGINT);
    check(!sigprocmask(SIG_BLOCK, &blocked, NULL), "block SIGINT");
    check(signal(SIGUSR1, SIG_IGN) != SIG_ERR, "ignore SIGUSR1");
  }
  exec_later();
  _exit(78);
}

static void stop_and_continue(pid_t pid) {
  int status;
  check(!kill(pid, SIGSTOP), "stop child");
  check(waitpid(pid, &status, WUNTRACED) == pid && WIFSTOPPED(status), "child stopped");
  check(!kill(pid, SIGCONT), "continue child");
  check(waitpid(pid, &status, WCONTINUED) == pid && WIFCONTINUED(status), "child continued");
}

static void exec_forked(void) {
  child_status = 0;
  pid_t pid = fork();
  if (!pid) exec_child();
  check(pid > 0, "fork");
  await_download();
  if (is("exec-wait-stop")) stop_and_continue(pid);
  else check(!kill(pid, SIGINT), "interrupt child");
  if (is("exec-wait-kept")) check(!kill(pid, SIGUSR1), "ignored signal");
  if (!is("exec-wait-child")) report_signals();
  reap(pid);
}

static int exec_waits(void) {
  handle(SIGINT, on_interrupt, is("exec-wait-restart") ? SA_RESTART : 0);
  if (is("exec-wait-unchanged")) exec_unchanged();
  else if (is("exec-wait-thread")) exec_second_thread();
  else if (is("exec-wait-job")) exec_with_job();
  else if (is("exec-wait-often")) exec_signalled_often();
  else if (is("exec-wait-child") || is("exec-wait-stop") || is("exec-wait-kept")) {
    exec_forked();
    return 0;
  } else if (is("exec-wait-jump") && sigsetjmp(landed, 1)) {
    check(interrupts == 1, "handler left by siglongjmp");
    exec_later();
  } else exec_later();
  check(0, "exec returned");
  return 1;
}

static int exec_arrived(const char *from) {
  scenario = from;
  if (is("exec-wait-kept")) {
    sigset_t pending;
    check(!sigpending(&pending) && sigismember(&pending, SIGINT), "SIGINT stays pending");
  }
  if (is("exec-wait-unchanged")) verify_mask(1);
  say("%s ok\n", scenario);
  return 0;
}
