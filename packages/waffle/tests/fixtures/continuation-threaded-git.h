// start_async uses a pthread for convert's filter. In fetch-pack the caller
// instead starts index-pack while a second thread demultiplexes its input.
static int sideband[2], output[2];
static int early_close;

static void eof(int fd) {
  char c;
  check(read(fd, &c, 1) == 0 && !close(fd), "pipe EOF");
}

static void *pump(void *arg) {
  char c;
  if (early_close) {
    eof(sideband[0]);
    check(!close(output[1]), "demux closes before fork");
  }
  atomic_store(&ready, 1);
  // A short pack lets the demultiplexer retire as the main thread forks.
  if (early_close) return arg;
  check(read(sideband[0], &c, 1) == 1 && write(output[1], &c, 1) == 1, "relay");
  eof(sideband[0]);
  check(!close(output[1]), "demux closes after fork");
  return arg;
}

static int git_successor(void) {
  int script = open("./script", O_RDONLY);
  check(script >= 0 && !close(script), "fallback input");
  verify_mask(is("index-pack-pipe"));
  char path[256];
  check(getcwd(path, sizeof path) && strstr(path, "/checkout"), "exec cwd");
  check(write(STDOUT_FILENO, "pack", 4) == 4, "filter output");
  return child_status;
}

static void git_command(void) {
  int block = is("filter-pipe") || is("demux-pipe");
  verify_mask(block);
  int errors[2], result[2];
  check(!pipe2(errors, O_CLOEXEC) && !pipe(result), "command pipes");
  check(!mkdir("checkout", 0755), "checkout");
  int bad = open("checkout/script", O_CREAT | O_WRONLY, 0755);
  check(bad >= 0 && write(bad, "\0asm\377\377\377\377", 8) == 8 && !close(bad), "invalid executable");
  check(!chmod("checkout/script", 0755), "chmod script");
  sigset_t all, old;
  sigfillset(&all);
  check(!sigprocmask(SIG_SETMASK, &all, &old), "block for fork");
  pid_t pid = fork();
  if (!pid) {
    sigset_t inherited;
    if (sigprocmask(SIG_BLOCK, NULL, &inherited) || !sigismember(&inherited, SIGTERM) ||
        !sigismember(&inherited, SIGPIPE)) _exit(76);
    if (close(errors[0]) || close(result[0]) || dup2(result[1], STDOUT_FILENO) < 0 ||
        close(result[1]) || chdir("checkout") || signal(SIGPIPE, SIG_DFL) == SIG_ERR ||
        sigprocmask(SIG_SETMASK, &old, NULL)) _exit(72);
    execl("./missing", "missing", (char *)NULL);
    if (errno != ENOENT) _exit(73);
    execl("./script", "script", (char *)NULL);
    if (errno != ENOEXEC) _exit(74);
    execl(program, program, block ? "index-pack-pipe" : "index-pack", "./script", (char *)NULL);
    int failure = errno;
    if (write(errors[1], &failure, sizeof failure) != sizeof failure) _exit(77);
    _exit(75);
  }
  check(pid > 0, "start command");
  check(!sigprocmask(SIG_SETMASK, &old, NULL), "restore parent mask");
  check(!close(errors[1]) && !close(result[1]), "drop parent writers");
  eof(errors[0]);
  reap(pid);
  char buf[4];
  check(read(result[0], buf, sizeof buf) == 4 && !memcmp(buf, "pack", 4), "read pack");
  eof(result[0]);
}

static void demux(void) {
  early_close = is("demux-pipe");
  change_mask(early_close);
  check(!pipe(sideband) && !pipe(output), "sideband pipes");
  if (early_close) check(!close(sideband[1]), "early EOF");
  pthread_t peer = create(pump, &original);
  while (!atomic_load(&ready)) sched_yield();
  git_command();
  if (!early_close) {
    check(write(sideband[1], "d", 1) == 1 && !close(sideband[1]), "wake demux");
    char c;
    check(read(output[0], &c, 1) == 1 && c == 'd', "demux output");
  }
  eof(output[0]);
  join(peer, &original);
}
