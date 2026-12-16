// Differential Linux-parity fixture for sealed memfd_create(2), F_SEAL_EXEC,
// MFD_NOEXEC_SEAL, MFD_EXEC, /proc/self/fd readlink & reopen, SCM_RIGHTS
// transfer, and epoll_ctl(ADD, memfd) -> EPERM.
// Compiled natively on Linux and against Waffle's wasi-libc (single-threaded
// and threaded); all builds must produce fixtures/libc-memfd-seals.expected.
#define _GNU_SOURCE
#define _WASI_EMULATED_MMAN
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#include "libc-fixture.h"

static void check_proc_link(int fd, const char *expected, const char *label) {
  char path[64];
  char target[256];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(path, target, sizeof target - 1);
  check(n > 0 && (size_t)n < sizeof target, label);
  target[n] = '\0';
  check(strcmp(target, expected) == 0, label);
}

static int transfer_fd_scm_rights(int send_fd) {
  int pair[2] = {-1, -1};
  check(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) == 0,
        "socketpair");

  char tag = 'M';
  struct iovec tx_iov = {.iov_base = &tag, .iov_len = 1};
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } tx_ctrl;
  memset(&tx_ctrl, 0, sizeof tx_ctrl);
  struct msghdr tx_msg;
  memset(&tx_msg, 0, sizeof tx_msg);
  tx_msg.msg_iov = &tx_iov;
  tx_msg.msg_iovlen = 1;
  tx_msg.msg_control = tx_ctrl.buf;
  tx_msg.msg_controllen = sizeof tx_ctrl.buf;
  struct cmsghdr *hdr = CMSG_FIRSTHDR(&tx_msg);
  check(hdr != NULL, "tx cmsg hdr");
  hdr->cmsg_level = SOL_SOCKET;
  hdr->cmsg_type = SCM_RIGHTS;
  hdr->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(hdr), &send_fd, sizeof send_fd);
  check(sendmsg(pair[0], &tx_msg, 0) == 1, "sendmsg scm_rights");

  char rx_tag = 0;
  struct iovec rx_iov = {.iov_base = &rx_tag, .iov_len = 1};
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } rx_ctrl;
  memset(&rx_ctrl, 0, sizeof rx_ctrl);
  struct msghdr rx_msg;
  memset(&rx_msg, 0, sizeof rx_msg);
  rx_msg.msg_iov = &rx_iov;
  rx_msg.msg_iovlen = 1;
  rx_msg.msg_control = rx_ctrl.buf;
  rx_msg.msg_controllen = sizeof rx_ctrl.buf;
  check(recvmsg(pair[1], &rx_msg, MSG_CMSG_CLOEXEC) == 1, "recvmsg scm_rights");
  check(rx_tag == 'M' && (rx_msg.msg_flags & MSG_CTRUNC) == 0,
        "recvmsg payload");
  struct cmsghdr *rx_hdr = CMSG_FIRSTHDR(&rx_msg);
  check(rx_hdr != NULL && rx_hdr->cmsg_level == SOL_SOCKET &&
            rx_hdr->cmsg_type == SCM_RIGHTS,
        "rx cmsg hdr");
  int rx_fd = -1;
  memcpy(&rx_fd, CMSG_DATA(rx_hdr), sizeof rx_fd);
  check(rx_fd >= 0, "rx fd valid");
  check(close(pair[0]) == 0 && close(pair[1]) == 0, "close pair");
  return rx_fd;
}

static void test_flag_modes_and_validation(void) {
  // 1. Conflicting flags MFD_NOEXEC_SEAL | MFD_EXEC -> EINVAL.
  errno = 0;
  check(memfd_create("bad-flags", MFD_NOEXEC_SEAL | MFD_EXEC) == -1 &&
            errno == EINVAL,
        "MFD_NOEXEC_SEAL|MFD_EXEC EINVAL");
  say("conflict-flags: EINVAL\n");

  // 2. MFD_CLOEXEC without MFD_ALLOW_SEALING: pre-sealed with F_SEAL_SEAL,
  //    mode 0777, F_ADD_SEALS -> EPERM.
  int plain = memfd_create("plain", MFD_CLOEXEC);
  check(plain >= 0, "memfd plain");
  check(fcntl(plain, F_GETFD) == FD_CLOEXEC, "plain cloexec");
  struct stat st;
  check(fstat(plain, &st) == 0 && (st.st_mode & 0777) == 0777, "plain mode");
  check(fcntl(plain, F_GET_SEALS) == F_SEAL_SEAL, "plain seals");
  errno = 0;
  check(fcntl(plain, F_ADD_SEALS, F_SEAL_WRITE) == -1 && errno == EPERM,
        "plain add seal EPERM");
  check(close(plain) == 0, "close plain");
  say("plain-memfd: mode=0777 seals=SEAL add=EPERM\n");

  // 3. MFD_NOEXEC_SEAL: mode 0666, F_SEAL_EXEC set, further seals allowed,
  //    fchmod adding execute bits rejected with EPERM, non-exec allowed.
  int noexec = memfd_create("noexec-doc", MFD_CLOEXEC | MFD_NOEXEC_SEAL);
  check(noexec >= 0, "memfd noexec");
  check(fcntl(noexec, F_GETFD) == FD_CLOEXEC, "noexec cloexec");
  check(fstat(noexec, &st) == 0 && (st.st_mode & 0777) == 0666, "noexec mode");
  int seals = fcntl(noexec, F_GET_SEALS);
  check(seals == F_SEAL_EXEC, "noexec initial seals");
  errno = 0;
  check(fchmod(noexec, 0755) == -1 && errno == EPERM, "noexec fchmod +x EPERM");
  check(fchmod(noexec, 0640) == 0, "noexec fchmod 0640");
  check(fstat(noexec, &st) == 0 && (st.st_mode & 0777) == 0640,
        "noexec mode 0640");
  check(fcntl(noexec, F_ADD_SEALS, F_SEAL_SHRINK) == 0, "noexec add shrink");
  check(fcntl(noexec, F_GET_SEALS) == (F_SEAL_EXEC | F_SEAL_SHRINK),
        "noexec seals after shrink");
  check(close(noexec) == 0, "close noexec");
  say("noexec-seal: mode=0666 fchmod_x=EPERM fchmod_rw=ok\n");

  // 4. MFD_EXEC: mode 0777, F_SEAL_SEAL when MFD_ALLOW_SEALING omitted,
  //    0 seals when MFD_ALLOW_SEALING passed.
  int exec_locked = memfd_create("exec-locked", MFD_CLOEXEC | MFD_EXEC);
  check(exec_locked >= 0, "memfd exec locked");
  check(fstat(exec_locked, &st) == 0 && (st.st_mode & 0777) == 0777,
        "exec locked mode");
  check(fcntl(exec_locked, F_GET_SEALS) == F_SEAL_SEAL, "exec locked seals");
  check(close(exec_locked) == 0, "close exec locked");

  int exec_open =
      memfd_create("exec-open", MFD_CLOEXEC | MFD_EXEC | MFD_ALLOW_SEALING);
  check(exec_open >= 0, "memfd exec open");
  check(fstat(exec_open, &st) == 0 && (st.st_mode & 0777) == 0777,
        "exec open mode");
  check(fcntl(exec_open, F_GET_SEALS) == 0, "exec open seals");
  check(close(exec_open) == 0, "close exec open");
  say("exec-flag: locked=SEAL open=0\n");
}

static void test_seals_procfs_transfer_and_epoll(void) {
  int fd = memfd_create("sealed-doc", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  check(fd >= 0, "memfd sealed-doc");
  check(fcntl(fd, F_GETFD) == FD_CLOEXEC, "sealed-doc cloexec");
  check(fcntl(fd, F_GET_SEALS) == 0, "sealed-doc initial seals");

  const char payload[] = "hello-memfd";
  check(write(fd, payload, sizeof payload - 1) == (ssize_t)(sizeof payload - 1),
        "write memfd");

  // Apply shrink, grow, future-write, write, and final seal step by step.
  check(fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK) == 0, "add shrink");
  errno = 0;
  check(ftruncate(fd, 4) == -1 && errno == EPERM, "shrink EPERM");

  check(fcntl(fd, F_ADD_SEALS, F_SEAL_GROW) == 0, "add grow");
  errno = 0;
  check(ftruncate(fd, 64) == -1 && errno == EPERM, "grow EPERM");

  check(fcntl(fd, F_ADD_SEALS, F_SEAL_FUTURE_WRITE) == 0, "add future write");
  check((fcntl(fd, F_GET_SEALS) & F_SEAL_FUTURE_WRITE) != 0,
        "has future write");

  check(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE) == 0, "add write");
  errno = 0;
  check(write(fd, "!", 1) == -1 && errno == EPERM, "write EPERM");

  check(fcntl(fd, F_ADD_SEALS, F_SEAL_SEAL) == 0, "add seal");
  errno = 0;
  check(fcntl(fd, F_ADD_SEALS, F_SEAL_EXEC) == -1 && errno == EPERM,
        "post-seal add EPERM");

  int expected_seals = F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_FUTURE_WRITE |
                       F_SEAL_WRITE | F_SEAL_SEAL;
  check(fcntl(fd, F_GET_SEALS) == expected_seals, "all seals present");
  say("seals-enforced: shrink=EPERM grow=EPERM write=EPERM seal=EPERM\n");

  // /proc/self/fd/N readlink format and O_RDONLY reopen.
  const char *expected_link = "/memfd:sealed-doc (deleted)";
  check_proc_link(fd, expected_link, "proc readlink original");

  char proc_path[64];
  snprintf(proc_path, sizeof proc_path, "/proc/self/fd/%d", fd);
  int reopened = open(proc_path, O_RDONLY | O_CLOEXEC);
  check(reopened >= 0, "reopen /proc/self/fd");
  check(fcntl(reopened, F_GET_SEALS) == expected_seals, "reopened seals");
  check_proc_link(reopened, expected_link, "proc readlink reopened");
  char buf[32];
  memset(buf, 0, sizeof buf);
  check(read(reopened, buf, sizeof buf) == (ssize_t)(sizeof payload - 1),
        "read reopened");
  check(strcmp(buf, payload) == 0, "reopened content");
  check(close(reopened) == 0, "close reopened");
  say("proc-reopen: link=%s data=%s\n", expected_link, buf);

  // SCM_RIGHTS transfer of sealed memfd.
  int rx_fd = transfer_fd_scm_rights(fd);
  check(fcntl(rx_fd, F_GETFD) == FD_CLOEXEC, "rx_fd cloexec");
  check(fcntl(rx_fd, F_GET_SEALS) == expected_seals, "rx_fd seals");
  check_proc_link(rx_fd, expected_link, "proc readlink rx_fd");
  memset(buf, 0, sizeof buf);
  check(pread(rx_fd, buf, sizeof buf - 1, 0) == (ssize_t)(sizeof payload - 1),
        "pread rx_fd");
  check(strcmp(buf, payload) == 0, "rx_fd content");
  errno = 0;
  check(write(rx_fd, "x", 1) == -1 && errno == EPERM, "rx_fd write EPERM");
  say("scm-rights: seals=ok write=EPERM data=%s\n", buf);

  // epoll_ctl(ADD, memfd) -> EPERM.
  int ep = epoll_create1(EPOLL_CLOEXEC);
  check(ep >= 0, "epoll_create1");
  struct epoll_event ev = {.events = EPOLLIN, .data.u64 = 1};
  errno = 0;
  check(epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev) == -1 && errno == EPERM,
        "epoll_ctl ADD memfd EPERM");
  say("epoll-memfd: EPERM\n");

  check(close(ep) == 0 && close(rx_fd) == 0 && close(fd) == 0, "close all");
}

int main(void) {
  test_flag_modes_and_validation();
  test_seals_procfs_transfer_and_epoll();
  return 0;
}
