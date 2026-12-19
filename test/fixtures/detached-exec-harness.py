import ctypes
import os
import subprocess
import sys


libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), "Could not become a child subreaper")

daemon = subprocess.run(sys.argv[1:], capture_output=True, text=True)
if daemon.returncode:
    sys.stderr.write(daemon.stderr)
    sys.exit(daemon.returncode)
sys.stdout.write(daemon.stdout)
sys.stdout.flush()
sys.stdin.readline()
while True:
    try:
        os.waitpid(-1, 0)
    except ChildProcessError:
        break
