import array
import fcntl
import json
import os
import pty
import select
import socket
import struct
import sys
import termios
import tty

master, slave = pty.openpty()
tty.setraw(slave)
connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
connection.connect(sys.argv[1])
connection.sendmsg(
    [b'{"type":"terminal"}'],
    [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [master]))],
)
connection.recv(4096)
connection.close()
os.close(master)
os.write(slave, b"terminal ready\n")

pending = b""
while True:
    readable, _, _ = select.select([slave, 0], [], [])
    if slave in readable:
        data = os.read(slave, 65536)
        if not data:
            break
        print(json.dumps({"input": data.decode("utf-8")}), flush=True)
    if 0 in readable:
        data = os.read(0, 4096)
        if not data:
            break
        pending += data
        while b"\n" in pending:
            command, pending = pending.split(b"\n", 1)
            if command == b"size":
                height, width, _, _ = struct.unpack(
                    "HHHH", fcntl.ioctl(slave, termios.TIOCGWINSZ, bytes(8))
                )
                print(json.dumps({"height": height, "width": width}), flush=True)

os.close(slave)
