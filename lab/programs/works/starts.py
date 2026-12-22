"""A program that starts others, feeds them and collects what they print, with what this build of Python has: posix_spawnp."""
import os, sys, json, hashlib


def run(argv, data=b""):
    in_r, in_w = os.pipe2(0)
    out_r, out_w = os.pipe2(0)
    actions = [
        (os.POSIX_SPAWN_DUP2, in_r, 0),
        (os.POSIX_SPAWN_DUP2, out_w, 1),
        (os.POSIX_SPAWN_CLOSE, in_w),
        (os.POSIX_SPAWN_CLOSE, out_r),
    ]
    pid = os.posix_spawnp(argv[0], argv, os.environ, file_actions=actions)
    os.close(in_r)
    os.close(out_w)
    if data:
        os.write(in_w, data)
    os.close(in_w)
    parts = []
    while part := os.read(out_r, 65536):
        parts.append(part)
    os.close(out_r)
    _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status), b"".join(parts)


count = int(sys.argv[1])
digest = hashlib.sha256()
for i in range(count):
    code, out = run(["sort", "-n"], b"".join(b"%d\n" % (j * 7919 % 1000) for j in range(i % 50 + 1)))
    digest.update(out)
    code, out = run(["sh", "-c", "read a; echo $((a * 2)); exit $((a % 3))"], b"%d\n" % i)
    digest.update(out + b"%d" % code)
print(json.dumps({"runs": count * 2, "digest": digest.hexdigest()[:16]}))
