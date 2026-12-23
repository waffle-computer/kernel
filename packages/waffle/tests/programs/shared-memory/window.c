/* A program draws a window in shared memory, and the one that shows it gets the file through a socket. */
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/wait.h>

#include "pieces.h"
/* `<pthread.h>` is here only so that it gets a memory that others can map, and `fork(` because the runner looks for it. */
#define FRAMES 60
#define BUFFERS 2

/* What the programs say to each other. A file comes along with `POOL`. */
enum kind { POOL, FRAME, SHOWN, DONE };
struct message {
  enum kind kind;
  int width, height;
  int buffer;
  int number;
};

static void send_message(int socket, struct message message, int fd) {
  char space[CMSG_SPACE(sizeof fd)] = {0};
  struct iovec bytes = {&message, sizeof message};
  struct msghdr all = {.msg_iov = &bytes, .msg_iovlen = 1};
  if (fd >= 0) {
    all.msg_control = space;
    all.msg_controllen = sizeof space;
    struct cmsghdr *head = CMSG_FIRSTHDR(&all);
    head->cmsg_level = SOL_SOCKET;
    head->cmsg_type = SCM_RIGHTS;
    head->cmsg_len = CMSG_LEN(sizeof fd);
    memcpy(CMSG_DATA(head), &fd, sizeof fd);
  }
  MUST(sendmsg(socket, &all, 0) == sizeof message);
}
/* Answers 0 when the other side has gone. */
static int receive_message(int socket, struct message *message, int *fd) {
  char space[CMSG_SPACE(sizeof *fd)];
  struct iovec bytes = {message, sizeof *message};
  struct msghdr all = {
      .msg_iov = &bytes, .msg_iovlen = 1, .msg_control = space, .msg_controllen = sizeof space};
  ssize_t got = recvmsg(socket, &all, 0);
  MUST(got == 0 || got == sizeof *message);
  struct cmsghdr *head = CMSG_FIRSTHDR(&all);
  *fd = -1;
  if (head != NULL && head->cmsg_type == SCM_RIGHTS) memcpy(fd, CMSG_DATA(head), sizeof *fd);
  return got > 0;
}

static size_t pool_bytes(int width, int height) {
  return (size_t)width * (size_t)height * sizeof(uint32_t) * BUFFERS;
}
static uint32_t *buffer_of(uint32_t *pool, struct message about) {
  return pool + (size_t)about.width * (size_t)about.height * (size_t)about.buffer;
}
static uint32_t color(int number, int x, int y) {
  return (uint32_t)number * 0x10101 + (uint32_t)x * 3 + (uint32_t)y * 7;
}

/* Draws all frames of one size, with one buffer on the screen and one to draw in. */
static void draw(int socket, uint32_t *pool, int width, int height) {
  struct message answer;
  int none;
  for (int number = 0; number < FRAMES; number++) {
    struct message about = {FRAME, width, height, number % BUFFERS, number};
    uint32_t *pixels = buffer_of(pool, about);
    for (int y = 0; y < height; y++)
      for (int x = 0; x < width; x++) pixels[y * width + x] = color(number, x, y);
    send_message(socket, about, -1);
    MUST(receive_message(socket, &answer, &none) && answer.kind == SHOWN);
  }
}
static int draws(int socket, int dies) {
  int fd = memfd_create("window", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  size_t small = pool_bytes(160, 120), large = pool_bytes(320, 200);
  MUST(fd >= 0 && ftruncate(fd, (off_t)small) == 0);
  MUST(fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK) == 0);
  uint32_t *pool = (uint32_t *)MAP(small, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  send_message(socket, (struct message){.kind = POOL, .width = 160, .height = 120}, fd);
  draw(socket, pool, 160, 120);
  /* The window gets larger, and its memory too. */
  MUST(ftruncate(fd, (off_t)large) == 0 && munmap(pool, small) == 0);
  pool = (uint32_t *)MAP(large, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  send_message(socket, (struct message){.kind = POOL, .width = 320, .height = 200}, fd);
  draw(socket, pool, 320, 200);
  pool[0] = 0xdead;
  send_message(socket, (struct message){.kind = DONE}, -1);
  while (dies) pause();
  return 0;
}

static int wrong_pixels(uint32_t *pixels, struct message about) {
  int wrong = 0;
  for (int y = 0; y < about.height; y++)
    for (int x = 0; x < about.width; x++)
      wrong += pixels[y * about.width + x] != color(about.number, x, y);
  return wrong;
}
/* Takes frames until the other one is done, and leaves the last mapping. */
static uint32_t *show(int socket) {
  struct message about;
  uint32_t *pool = NULL;
  size_t bytes = 0;
  int fd, frames = 0, wrong = 0;
  while (receive_message(socket, &about, &fd) && about.kind != DONE) {
    if (about.kind == FRAME) {
      frames++;
      wrong += wrong_pixels(buffer_of(pool, about), about);
      send_message(socket, (struct message){.kind = SHOWN}, -1);
      continue;
    }
    MUST(fd >= 0);
    if (pool != NULL) MUST(munmap(pool, bytes) == 0);
    bytes = pool_bytes(about.width, about.height);
    printf("%d x %d, and it can't get shorter: %d\n", about.width, about.height,
           fcntl(fd, F_GET_SEALS) == F_SEAL_SHRINK);
    pool = (uint32_t *)MAP(bytes, PROT_READ, MAP_SHARED, fd, 0);
    MUST(close(fd) == 0);
  }
  printf("%d frames, %d wrong pixels\n", frames, wrong);
  return pool;
}
static void window(int dies) {
  int ends[2], status;
  MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, ends) == 0);
  fflush(stdout);
  pid_t pid = fork();
  MUST(pid >= 0);
  if (pid == 0) {
    close(ends[0]);
    int result = draws(ends[1], dies);
    fflush(stdout);
    _exit(result);
  }
  close(ends[1]);
  uint32_t *pool = show(ends[0]);
  if (dies) MUST(kill(pid, SIGKILL) == 0);
  MUST(waitpid(pid, &status, 0) == pid);
  if (WIFSIGNALED(status)) printf("ended by signal %d\n", WTERMSIG(status));
  else printf("status %d\n", WEXITSTATUS(status));
  MUST(pool != NULL);
  printf("its last picture stays: %x\n", pool[0]);
}
static void shows(void) { window(0); }
static void dies(void) { window(1); }

int main(int argc, char **argv) {
  static const struct scene scenes[] = {{"shows", shows}, {"dies", dies}};
  return PLAY(scenes, argc, argv);
}
