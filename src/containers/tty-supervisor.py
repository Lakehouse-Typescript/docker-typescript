import ctypes
import os
import subprocess
import sys


def main():
    pid_path, *command = sys.argv[1:]
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "Could not become a child subreaper")
    runtime = subprocess.Popen(command)
    result = runtime.wait()
    if result:
        return result if result > 0 else 128 - result
    with open(pid_path, encoding="utf-8") as pid_file:
        container_pid = int(pid_file.read().strip())
    while True:
        pid, status = os.waitpid(-1, 0)
        if pid == container_pid:
            return os.waitstatus_to_exitcode(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(str(error), file=sys.stderr, flush=True)
        sys.exit(1)
