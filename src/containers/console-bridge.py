import array
import errno
import fcntl
import json
import os
import select
import socket
import struct
import sys
import termios


def listen(path):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    os.chmod(path, 0o600)
    server.listen(4)
    return server


def receive_console(server):
    connection, _ = server.accept()
    try:
        message, ancillary, flags, _ = connection.recvmsg(4096, socket.CMSG_SPACE(array.array("i").itemsize))
        if flags & socket.MSG_CTRUNC:
            raise RuntimeError("runc console descriptor was truncated")
        request = json.loads(message.decode("utf-8")) if message.startswith(b"{") else None
        if request is not None and request.get("type") != "terminal":
            raise RuntimeError("runc sent an unexpected console request")
        for level, kind, payload in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                descriptors = array.array("i")
                descriptors.frombytes(payload[:len(payload) - (len(payload) % descriptors.itemsize)])
                if descriptors:
                    if request is not None:
                        connection.sendall(b'{"type":"success"}\n')
                    return descriptors[0]
        raise RuntimeError("runc did not send a console descriptor")
    finally:
        connection.close()


def handle_control(server, master):
    connection, _ = server.accept()
    with connection:
        connection.settimeout(1.0)
        stream = connection.makefile("rb")
        try:
            command = json.loads(stream.readline(4096))
            if command.get("type") == "resize":
                height = int(command["height"])
                width = int(command["width"])
                fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", height, width, 0, 0))
                response = {"ok": True}
            else:
                response = {"ok": False, "message": "unsupported command"}
        except Exception as error:
            response = {"ok": False, "message": str(error)}
        connection.sendall((json.dumps(response) + "\n").encode("utf-8"))


def write_all(descriptor, data):
    remaining = memoryview(data)
    while remaining:
        try:
            written = os.write(descriptor, remaining)
            remaining = remaining[written:]
        except InterruptedError:
            continue


def main():
    console_path, control_path, ready_path, initial_height, initial_width = sys.argv[1:6]
    console_server = listen(console_path)
    control_server = listen(control_path)
    with open(ready_path, "x", encoding="utf-8") as ready:
        ready.write("ready\n")
    master = receive_console(console_server)
    os.set_blocking(master, False)
    fcntl.ioctl(master, termios.TIOCSWINSZ,
                struct.pack("HHHH", int(initial_height), int(initial_width), 0, 0))
    console_server.close()

    stdin_open = True
    pending_input = bytearray()
    while True:
        readers = [master, control_server]
        if stdin_open:
            readers.append(0)
        writers = [master] if pending_input else []
        readable, writable, _ = select.select(readers, writers, [], 1.0)

        if control_server in readable:
            handle_control(control_server, master)
        if 0 in readable:
            try:
                incoming = os.read(0, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    incoming = b""
                else:
                    raise
            if incoming:
                pending_input.extend(incoming)
            else:
                stdin_open = False

        if master in readable:
            try:
                output = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                if error.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    continue
                else:
                    raise
            if not output:
                break
            write_all(1, output)

        if master in writable and pending_input:
            try:
                written = os.write(master, pending_input)
                del pending_input[:written]
            except OSError as error:
                if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EIO):
                    raise

    os.close(master)
    control_server.close()
    for path in (console_path, control_path, ready_path):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
    try:
        os.rmdir(os.path.dirname(console_path))
    except OSError:
        pass


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr, flush=True)
        raise
