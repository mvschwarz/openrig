"""Run a test CLI in its own Windows console and send Ctrl+C on request."""

import ctypes
from ctypes import wintypes
import os
import subprocess
import sys


def interrupt(pid):
    console = ctypes.WinDLL("kernel32", use_last_error=True)
    console.FreeConsole()
    if not console.AttachConsole(pid):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        members = (wintypes.DWORD * 2)()
        count = console.GetConsoleProcessList(members, len(members))
        if count != len(members) or set(members) != {pid, os.getpid()}:
            raise RuntimeError("Ctrl+C requires a console containing only the fixture and its CLI")
        if not console.SetConsoleCtrlHandler(None, True):
            raise ctypes.WinError(ctypes.get_last_error())
        if not console.GenerateConsoleCtrlEvent(0, 0):  # CTRL_C_EVENT, whole private console
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        console.FreeConsole()


with subprocess.Popen(
    sys.argv[1:], stdin=subprocess.DEVNULL,
    stdout=sys.stdout, stderr=sys.stderr,
    creationflags=subprocess.CREATE_NEW_CONSOLE,
) as cli:
    try:
        if sys.stdin.readline() == "interrupt\n":
            interrupt(cli.pid)
        code = cli.wait(timeout=30)
    except BaseException:
        cli.kill()
        raise
sys.exit(code)
