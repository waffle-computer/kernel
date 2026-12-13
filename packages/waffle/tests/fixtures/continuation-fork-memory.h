// Control flow, replay and private memory checks for continuation-fork.c.
#include <setjmp.h>

static volatile int global_value;
static volatile unsigned constructors;
static pid_t constructor_pid;

__attribute__((constructor)) static void remember_start(void) {
  constructors++;
  constructor_pid = getpid();
}

static void private_copy(void) {
  int effects[2], reply[2];
  check(pipe(effects) == 0 && pipe(reply) == 0, "copy pipes");
  volatile int stack = 11;
  volatile int *heap = malloc(sizeof *heap);
  check(heap != NULL, "allocate before fork");
  *heap = 22;
  global_value = 33;
  pid_t original = getpid();
  check(write(effects[1], "P", 1) == 1, "prior effect");
  pid_t pid = start_child();
  check(constructors == 1 && constructor_pid == original, "constructor replay");
  check(stack == 11 && *heap == 22 && global_value == 33, "initial memory");
  if (!pid) {
    check(close(reply[1]) == 0, "close child reply writer");
    stack++;
    *heap += 2;
    global_value += 3;
    check(write(effects[1], "C", 1) == 1, "child mutation");
    expect_bytes(reply[0], "R");
    check(stack == 12 && *heap == 24 && global_value == 36, "child memory");
    _exit(0);
  }
  check(close(effects[1]) == 0, "close effects writer");
  expect_bytes(effects[0], "PC");
  check(stack == 11 && *heap == 22 && global_value == 33, "parent memory");
  stack = *heap = global_value = 44;
  check(write(reply[1], "R", 1) == 1, "parent mutation");
  expect_exit(pid, 0);
  expect_eof(effects[0]);
  check(stack == 44 && *heap == 44 && global_value == 44, "final memory");
  free((void *)heap);
}

static void descendant(void) {
  pid_t root = getpid();
  pid_t child = start_child();
  if (child) {
    expect_exit(child, 12);
    return;
  }
  pid_t middle = getpid();
  check(getppid() == root && middle != root, "child ancestry");
  pid_t grandchild = start_child();
  if (!grandchild) {
    check(getppid() == middle && getpid() != middle && getpid() != root, "grandchild ancestry");
    _exit(23);
  }
  expect_exit(grandchild, 23);
  check(getppid() == root && getpid() == middle, "middle identity");
  _exit(12);
}

static void serial_32(void) {
  enum { rounds = 32 };
  pid_t seen[rounds];
  for (int i = 0; i < rounds; ++i) {
    pid_t pid = start_child();
    if (!pid)
      _exit(i + 1);
    expect_exit(pid, i + 1);
    for (int j = 0; j < i; ++j)
      check(seen[j] != pid, "reused child PID");
    seen[i] = pid;
  }
}

// Keep two live SjLj frames. Both branches must unwind past the inner catch.
static volatile pid_t jump_pid;

__attribute__((noinline)) static void jump_past_inner(jmp_buf outer) {
  jmp_buf inner;
  if (setjmp(inner) != 0)
    check(0, "jump landed in inner handler");
  jump_pid = start_child();
  longjmp(outer, jump_pid ? 1 : 2);
}

static void jump_both(void) {
  jmp_buf outer;
  switch (setjmp(outer)) {
  case 0:
    jump_past_inner(outer);
    check(0, "longjmp returned");
    return;
  case 1:
    expect_exit(jump_pid, 45);
    return;
  case 2:
    check(jump_pid == 0, "wrong child jump");
    _exit(45);
  default:
    check(0, "unexpected jump value");
  }
}

__attribute__((noinline)) static void jump_before_fork(jmp_buf env) { longjmp(env, 1); }

static void jump_then_fork(void) {
  jmp_buf env;
  if (setjmp(env) == 0)
    jump_before_fork(env);
  pid_t child = start_child();
  if (!child)
    _exit(46);
  expect_exit(child, 46);
}

// A pipe or shared directory description would consume lifetime control
// quota. Stop both children instead, so exit proof must leave zero debt.
static void capacity(void) {
  enum { root_preopen = 3, first_status = 21, count = 2 };
  check(close(root_preopen) == 0, "close root preopen");
  pid_t children[count];
  for (int i = 0; i < count; ++i) {
    children[i] = start_child();
    if (!children[i]) {
      check(raise(SIGSTOP) == 0, "stop live child");
      _exit(first_status + i);
    }
    int status;
    check(waitpid(children[i], &status, WUNTRACED) == children[i] && WIFSTOPPED(status) &&
              WSTOPSIG(status) == SIGSTOP, "child did not stop");
  }
  errno = 0;
  check(fork() == -1 && errno == ENOMEM, "expected exhausted guest budget");
  for (int i = 0; i < count; ++i) {
    check(kill(children[i], SIGCONT) == 0, "resume live child");
    expect_exit(children[i], first_status + i);
  }
}

// Eight independent 64-bit loads stay live across every recursive call.
// Together with the frame trailers they exceed the shipped 64 KiB arena.
static volatile uint64_t words[] = {11, 13, 17, 19, 23, 29, 31, 37};

__attribute__((noinline)) static pid_t deep_fork(unsigned depth) {
  if (!depth)
    return start_child();
  uint64_t a = words[0], b = words[1], c = words[2], d = words[3];
  uint64_t e = words[4], f = words[5], g = words[6], h = words[7];
  pid_t pid = deep_fork(depth - 1);
  check(a == 11 && b == 13 && c == 17 && d == 19, "first saved words");
  check(e == 23 && f == 29 && g == 31 && h == 37, "last saved words");
  return pid;
}

static void arena_growth(void) {
  for (int round = 0; round < 2; ++round) {
    void *before = sbrk(0);
    check(before != (void *)-1, "read initial break");
    pid_t pid = deep_fork(1024);
#ifdef __wasm__
    // Linux has no continuation arena. Observe the break before malloc can grow it.
    void *after = sbrk(0);
    check(after != (void *)-1, "read restored break");
    if (round == 0)
      check((uintptr_t)after > (uintptr_t)before, "arena did not grow");
    else
      check(after == before, "arena did not reuse its spare chunk");
#endif
    const size_t bytes = 256 * 1024;
    volatile unsigned char *allocation = malloc(bytes);
    check(allocation != NULL, "allocate after restore");
    allocation[0] = 17;
    allocation[bytes - 1] = 29;
    check(allocation[0] == 17 && allocation[bytes - 1] == 29, "heap after restore");
    free((void *)allocation);
    if (!pid)
      _exit(0);
    expect_exit(pid, 0);
  }
}

// Clang's Wasm address space 1 places this i64 in the instance's mutable
// globals. global_value lives in linear memory. Linux checks both as C globals.
#ifdef __wasm__
__attribute__((address_space(1)))
#endif
static volatile uint64_t replay_bits;
static const uint64_t replay_seed = UINT64_C(0xfedcba9876543210);
enum { replay_depth = 1024, replay_base = 137 };

__attribute__((noinline)) static pid_t replay_frames(unsigned depth, int warmup) {
  if (!depth) {
    pid_t pid = warmup ? getpid() : start_child();
    check(global_value == replay_base && replay_bits == replay_seed, "restored leaf globals");
    return pid;
  }
  // Six additional live i64s plus the two saved globals and the depth
  // account for 64 bytes per frame, even without the frame trailer.
  uint64_t a = words[0], b = words[1], c = words[2];
  uint64_t d = words[3], e = words[4], f = words[5];
  int saved = global_value--;
  uint64_t bits = replay_bits--;
  pid_t pid = replay_frames(depth - 1, warmup);
  check(a == 11 && b == 13 && c == 17 && d == 19 && e == 23 && f == 29, "replay words");
  check(saved == replay_base + (int)depth && bits == replay_seed + depth, "saved frame");
  int step = pid ? 3 : 7;
  check(global_value == replay_base + step * ((int)depth - 1), "replayed C global");
  check(replay_bits == replay_seed + step * (depth - 1), "replayed Wasm global");
  global_value += step;
  replay_bits += step;
  return pid;
}

static void deep_replay(void) {
  // Exercise the parent's descent and return path before the cold child
  // rewinds it. The first capture must cross the static 64 KiB arena.
  for (int warmup = 1; warmup >= 0; --warmup) {
    global_value = replay_base + replay_depth;
    replay_bits = replay_seed + replay_depth;
    void *before = sbrk(0);
    check(before != (void *)-1, "read replay break");
    pid_t pid = replay_frames(replay_depth, warmup);
    if (warmup)
      continue;
#ifdef __wasm__
    void *after = sbrk(0);
    check(after != (void *)-1 && (uintptr_t)after > (uintptr_t)before, "replay arena did not grow");
#endif
    if (pid)
      expect_exit(pid, 47);
    int delta = (pid ? 3 : 7) * replay_depth;
    check(global_value == replay_base + delta && replay_bits == replay_seed + delta, "final globals");
    if (!pid)
      _exit(47);
  }
}
