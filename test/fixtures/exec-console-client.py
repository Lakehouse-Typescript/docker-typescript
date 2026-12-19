import array
import fcntl
import os
import pty
import select
import socket
import struct
import sys
import termios
import time
import tty


console_path, release_path = sys.argv[1:]
master, slave = pty.openpty()
tty.setraw(slave)
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
    connection.connect(console_path)
    connection.sendmsg(
        [b'{"type":"terminal"}'],
        [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [master]))],
    )
    connection.recv(4096)
os.close(master)
os.write(slave, b"ready\n")
deadline = time.monotonic() + 15
while not os.path.exists(release_path):
    if time.monotonic() >= deadline:
        os.close(slave)
        sys.exit(1)
    readable, _, _ = select.select([slave], [], [], 0.05)
    if readable:
        data = os.read(slave, 65536)
        if not data:
            break
        if data == b"size\n":
            height, width, _, _ = struct.unpack(
                "HHHH", fcntl.ioctl(slave, termios.TIOCGWINSZ, bytes(8))
            )
            os.write(slave, f"size:{height}x{width}\n".encode())
        else:
            os.write(slave, b"echo:" + data)
os.write(slave, b"done\n")
os.close(slave)
sys.exit(7)
