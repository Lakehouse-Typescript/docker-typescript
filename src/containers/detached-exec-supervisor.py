import ctypes
import json
import os
import subprocess
import sys
import threading


def write_status(path, status):
    temporary = path + ".tmp-" + str(os.getpid())
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            json.dump(status, output)
        os.replace(temporary, path)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def main():
    pid_path, status_path, *command = sys.argv[1:]
    started = False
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
        write_status(status_path, {"state": "running", "pid": pid, "supervisorPid": os.getpid()})
        started = True
        while True:
            child, status = os.waitpid(-1, 0)
            if child == pid:
                code = os.waitstatus_to_exitcode(status)
                write_status(status_path, {"state": "exited", "exitCode": code if code >= 0 else 128 - code})
                reader.join(timeout=0.2)
                return
    except Exception as error:
        status = {"state": "exited", "exitCode": 255} if started else {"state": "failed", "message": str(error)}
        write_status(status_path, status)


if __name__ == "__main__":
    main()
