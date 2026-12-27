/* What a signal handler may do while its program waits for the graphics card. The argument says which. */
#include "card-steps.h"
#include <setjmp.h>
#include <signal.h>
#include <sys/time.h>

enum { TICK_US = 1000, SOME = 5, LONG_NAME = 8 * 1024 * 1024, LARGE_SURFACE = 100 };

static sigjmp_buf back;
static volatile sig_atomic_t is_waiting, ran_inside, ran;
static uint8_t large[LONG_NAME + 4096];

/* The first few only show that the wait goes on after a handler. */
static int is_time(void) { return is_waiting && ++ran_inside == SOME; }
static void run_exec(int signal) {
  (void)signal;
  char *argv[] = {"card", "open", "ask", NULL};
  if (is_time()) execv("/usr/bin/card", argv);
}
static void jump(int signal) {
  (void)signal;
  if (is_time()) siglongjmp(back, 1);
}
static void note(int signal) {
  (void)signal;
  ran++;
  if (is_waiting) ran_inside++;
}
static int32_t wait_for_replies(void) {
  is_waiting = 1;
  return read_replies(-1);
}
/* A surface with so long a name that its command waits for room many times. */
static uint32_t large_command(void) {
  WaffleGpuWriter writer = {large, sizeof(large), 0, 0};
  size_t start = waffle_gpu_begin(&writer, WAFFLE_GPU_OP_INSTANCE_CREATE_SURFACE);
  waffle_gpu_handle(&writer, LARGE_SURFACE, 1);
  waffle_gpu_handle(&writer, WAFFLE_GPU_ROOT_ID, WAFFLE_GPU_ROOT_GENERATION);
  waffle_gpu_u32(&writer, 1);
  waffle_gpu_u32(&writer, WAFFLE_GPU_SURFACE_SOURCE_WAFFLE);
  waffle_gpu_u32(&writer, 1);
  waffle_gpu_u32(&writer, LONG_NAME);
  memset(large + writer.offset, 'a', LONG_NAME);
  writer.offset += LONG_NAME;
  waffle_gpu_end(&writer, start);
  return (uint32_t)writer.offset;
}
static void tick_with(void (*handler)(int)) {
  struct sigaction action = {0};
  struct itimerval often = {{0, TICK_US}, {0, TICK_US}};
  action.sa_handler = handler;
  sigaction(SIGALRM, &action, NULL);
  setitimer(ITIMER_REAL, &often, NULL);
}
static void tick_no_more(void) {
  struct itimerval never = {{0, 0}, {0, 0}};
  setitimer(ITIMER_REAL, &never, NULL);
}
int main(int argc, char **argv) {
  if (argc != 2) return 2;
  setvbuf(stdout, NULL, _IOLBF, 0);
  printf("open %d\n", open_card());
  if (!strcmp(argv[1], "exec")) {
    tick_with(run_exec);
    printf("wait %d\n", wait_for_replies());
    return 1;
  }
  if (!strcmp(argv[1], "jump")) {
    if (!sigsetjmp(back, 1)) {
      tick_with(jump);
      printf("wait %d\n", wait_for_replies());
      return 1;
    }
    tick_no_more();
    printf("close %d\n", gpu_close(connection));
    printf("open %d\n", open_card());
    printf("ask %d\n", step("ask"));
    return 0;
  }
  if (strcmp(argv[1], "append")) return 2;
  uint32_t length = large_command();
  tick_with(note);
  is_waiting = 1;
  int32_t status = gpu_append(connection, large, length);
  is_waiting = 0;
  while (!ran) usleep(TICK_US);
  tick_no_more();
  printf("append %d\ninside %d\nask %d\n", status, (int)ran_inside, step("ask"));
  return 0;
}
