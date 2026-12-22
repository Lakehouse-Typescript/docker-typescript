import ctypes
import json
import os
import subprocess
import sys
import threading


def open_status(path, status):
    temporary = path + ".tmp-" + str(os.getpid())
    descriptor = None
    try:
        descriptor = os.open(temporary, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
        write_status_fd(descriptor, status)
        os.replace(temporary, path)
    except Exception:
        if descriptor is not None:
            os.close(descriptor)
        raise
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
    return descriptor


def write_status_fd(descriptor, status):
    data = json.dumps(status).encode("utf-8").ljust(128, b" ")
    if os.pwrite(descriptor, data, 0) != len(data):
        raise OSError("Could not write exec status")


def write_status(path, status):
    os.close(open_status(path, status))


def main():
    pid_path, status_path, *command = sys.argv[1:]
    started = False
    status_fd = None
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(36, 1, 0, 0, 0) != 0:
            raise OSError(ctypes.get_errno(), "Could not become a child subreaper")
        try:
            runtime = subprocess.Popen(command, stdin=subprocess.DEVNULL,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        except OSError as error:
            raise RuntimeError("Could not execute OCI runtime: " + str(error)) from error
        errors = bytearray()
        capture_errors = True

        def drain_errors():
            while True:
                chunk = os.read(runtime.stderr.fileno(), 8192)
                if not chunk:
                    return
                if capture_errors and len(errors) < 65536:
                    errors.extend(chunk[:65536 - len(errors)])

        reader = threading.Thread(target=drain_errors, daemon=True)
        reader.start()
        result = runtime.wait()
        if result:
            reader.join(timeout=0.2)
            message = errors.decode("utf-8", errors="replace").strip()
            raise RuntimeError(message or "OCI runtime command failed with exit code " + str(result))
        capture_errors = False
        errors.clear()
        try:
            with open(pid_path, encoding="utf-8") as pid_file:
                pid = int(pid_file.read().strip())
            if pid <= 0:
                raise ValueError()
        except (FileNotFoundError, ValueError) as error:
            raise RuntimeError("OCI runtime did not report an exec process ID") from error
        status_fd = open_status(status_path, {"state": "running", "pid": pid, "supervisorPid": os.getpid()})
        started = True
        while True:
            child, status = os.waitpid(-1, 0)
            if child == pid:
                code = os.waitstatus_to_exitcode(status)
                # The file can be unlinked when its container is removed.
                write_status_fd(status_fd, {"state": "exited", "exitCode": code if code >= 0 else 128 - code})
                reader.join(timeout=0.2)
                return
    except Exception as error:
        status = {"state": "exited", "exitCode": 255} if started else {"state": "failed", "message": str(error)}
        if status_fd is not None:
            write_status_fd(status_fd, status)
        else:
            write_status(status_path, status)
    finally:
        if status_fd is not None:
            os.close(status_fd)


if __name__ == "__main__":
    main()
