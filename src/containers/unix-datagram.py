import array
import errno
import os
import socket
import struct
import sys


def read_exact(size):
    data = bytearray()
    while len(data) < size:
        chunk = sys.stdin.buffer.read(size - len(data))
        if not chunk:
            return None
        data.extend(chunk)
    return bytes(data)


def respond(message):
    sys.stdout.write(message + "\n")
    sys.stdout.flush()


with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as connection:
    try:
        connection.connect(sys.argv[1])
    except OSError as error:
        respond("error " + str(error))
        sys.exit(1)
    respond("ready")
    while True:
        header = read_exact(4)
        if header is None:
            break
        size = struct.unpack(">I", header)[0]
        if size > 16 * 1024 * 1024:
            respond("error message too large")
            break
        message = read_exact(size)
        if message is None:
            break
        try:
            try:
                connection.send(message)
            except OSError as error:
                if "--journal" not in sys.argv or error.errno not in (errno.EMSGSIZE, errno.ENOBUFS):
                    raise
                with os.fdopen(os.memfd_create("journal", os.MFD_CLOEXEC), "w+b") as entry:
                    entry.write(message)
                    entry.flush()
                    entry.seek(0)
                    connection.sendmsg([b""], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [entry.fileno()]))])
            respond("ok")
        except OSError as error:
            respond("error " + str(error))
