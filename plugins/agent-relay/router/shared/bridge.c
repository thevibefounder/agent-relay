// macOS stdio adapter. No MCP parsing, discovery, retries of requests or provider access.
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static void check(int ok) {
    if (!ok) {
        fputs("Shared Relay connection refused\n", stderr);
        exit(1);
    }
}

static void peer(int fd) {
    uid_t uid;
    gid_t gid;
    check(getpeereid(fd, &uid, &gid) == 0 && uid == getuid());
}

static void executable(pid_t pid, const char *expected) {
    char actual[PROC_PIDPATHINFO_MAXSIZE];
    check(pid > 1 && proc_pidpath(pid, actual, sizeof actual) > 0 &&
          strcmp(actual, expected) == 0);
}

// The broker supplies an accepted socket on stdin. exec preserves the peer PID.
static void admit(const char *bridge, const char *parent) {
    peer(0);
    pid_t pid = 0;
    socklen_t len = sizeof pid;
    check(getsockopt(0, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) == 0 && len == sizeof pid);
    executable(pid, bridge);
    struct proc_bsdinfo info;
    check(proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) == sizeof info);
    executable(info.pbi_ppid, parent);
    printf("%d\n", pid);
}

static void send_all(int fd, const char *buf, ssize_t len) {
    while (len > 0) {
        ssize_t n = write(fd, buf, (size_t)len);
        if (n < 0 && errno == EINTR) continue;
        check(n > 0);
        len -= n;
        buf += n;
    }
}

static int attach(const char *path) {
    struct stat st;
    check(lstat(path, &st) == 0 && S_ISDIR(st.st_mode) &&
          st.st_uid == getuid() && (st.st_mode & 07777) == 0700);
    check(chdir(path) == 0);
    struct sockaddr_un addr = {.sun_family = AF_UNIX, .sun_path = "ipc"};
    for (int i = 0; i < 250; i++, usleep(20000)) {
        if (lstat("ipc", &st) != 0) {
            check(errno == ENOENT);
            continue;
        }
        check(S_ISSOCK(st.st_mode) && st.st_uid == getuid() && (st.st_mode & 07777) == 0600);
        int fd = socket(AF_UNIX, SOCK_STREAM, 0);
        check(fd >= 0);
        if (connect(fd, (struct sockaddr *)&addr, sizeof addr) != 0) {
            check(errno == ECONNREFUSED || errno == ENOENT);
            close(fd);
            continue;
        }
        peer(fd);
        int file = open("nonce", O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        char key[32], ack;
        check(file >= 0 && !fstat(file, &st) && S_ISREG(st.st_mode) &&
              st.st_uid == getuid() && (st.st_mode & 07777) == 0600 && st.st_size == 32);
        check(read(file, key, sizeof key) == sizeof key);
        close(file);
        send_all(fd, key, sizeof key);
        check(read(fd, &ack, 1) == 1 && ack == '+');
        return fd;
    }
    check(0);
    return -1;
}

int main(int argc, char **argv) {
    alarm(10);
    if (argc == 4 && !strcmp(argv[1], "--accept")) {
        admit(argv[2], argv[3]);
        return 0;
    }
    check(argc == 2 && getenv("AGENT_RELAY_DEPTH") && getenv("AGENT_ROUTER_DEPTH") &&
          !strcmp(getenv("AGENT_RELAY_DEPTH"), "0") && !strcmp(getenv("AGENT_ROUTER_DEPTH"), "0"));
    int fd = attach(argv[1]);
    alarm(0);
    struct pollfd inputs[2] = {{0, POLLIN, 0}, {fd, POLLIN, 0}};
    char buffer[16384];
    for (;;) {
        if (poll(inputs, 2, -1) < 0) {
            if (errno == EINTR) continue;
            return 1;
        }
        for (int i = 0; i < 2; i++) {
            if (!inputs[i].revents) continue;
            ssize_t n = read(inputs[i].fd, buffer, sizeof buffer);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return n < 0;
            send_all(i ? 1 : fd, buffer, n);
        }
    }
}
