"""qmux ConPTY bridge.

Runs one command inside a Windows pseudo console and relays it over this
process's stdin/stdout using small binary frames:

    frame = type (1 byte) | length (4 bytes, big endian) | payload

  hub -> bridge:  1 INPUT  bytes for the console
                  2 RESIZE cols (u16) | rows (u16)
                  3 KILL   (no payload)
  bridge -> hub:  1 OUTPUT bytes from the console
                  2 EXIT   exit code (i32)
                  3 READY  child process id (u32)

Standard library only. Run with `python -I conpty.py --spec <base64 json>`,
where the JSON is {"cmd": "<command line>", "cols": 80, "rows": 24}.
The child lives in a kill-on-close job object, so it never outlives the bridge.
"""
import base64
import ctypes
import ctypes.wintypes as wt
import json
import msvcrt
import os
import signal
import struct
import sys
import threading

k32 = ctypes.WinDLL("kernel32", use_last_error=True)

HRESULT = ctypes.c_long
HPCON = wt.HANDLE

EXTENDED_STARTUPINFO_PRESENT = 0x00080000
CREATE_SUSPENDED = 0x00000004
CREATE_UNICODE_ENVIRONMENT = 0x00000400
STARTF_USESTDHANDLES = 0x00000100
PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
WAIT_OBJECT_0 = 0
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9

T_INPUT, T_RESIZE, T_KILL = 1, 2, 3
T_OUTPUT, T_EXIT, T_READY = 1, 2, 3


class COORD(ctypes.Structure):
    _fields_ = [("X", wt.SHORT), ("Y", wt.SHORT)]


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wt.DWORD), ("lpReserved", wt.LPWSTR), ("lpDesktop", wt.LPWSTR),
        ("lpTitle", wt.LPWSTR), ("dwX", wt.DWORD), ("dwY", wt.DWORD),
        ("dwXSize", wt.DWORD), ("dwYSize", wt.DWORD), ("dwXCountChars", wt.DWORD),
        ("dwYCountChars", wt.DWORD), ("dwFillAttribute", wt.DWORD), ("dwFlags", wt.DWORD),
        ("wShowWindow", wt.WORD), ("cbReserved2", wt.WORD), ("lpReserved2", ctypes.c_void_p),
        ("hStdInput", wt.HANDLE), ("hStdOutput", wt.HANDLE), ("hStdError", wt.HANDLE),
    ]


class STARTUPINFOEXW(ctypes.Structure):
    _fields_ = [("StartupInfo", STARTUPINFOW), ("lpAttributeList", ctypes.c_void_p)]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [("hProcess", wt.HANDLE), ("hThread", wt.HANDLE),
                ("dwProcessId", wt.DWORD), ("dwThreadId", wt.DWORD)]


class IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in (
        "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
        "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_longlong), ("PerJobUserTimeLimit", ctypes.c_longlong),
        ("LimitFlags", wt.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wt.DWORD),
        ("Affinity", ctypes.c_size_t), ("PriorityClass", wt.DWORD), ("SchedulingClass", wt.DWORD),
    ]


class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION), ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


def _fn(name, restype, *argtypes):
    f = getattr(k32, name)
    f.restype = restype
    f.argtypes = argtypes
    return f


CreatePipe = _fn("CreatePipe", wt.BOOL, ctypes.POINTER(wt.HANDLE), ctypes.POINTER(wt.HANDLE), ctypes.c_void_p, wt.DWORD)
CreatePseudoConsole = _fn("CreatePseudoConsole", HRESULT, COORD, wt.HANDLE, wt.HANDLE, wt.DWORD, ctypes.POINTER(HPCON))
ResizePseudoConsole = _fn("ResizePseudoConsole", HRESULT, HPCON, COORD)
ClosePseudoConsole = _fn("ClosePseudoConsole", None, HPCON)
InitializeProcThreadAttributeList = _fn("InitializeProcThreadAttributeList", wt.BOOL, ctypes.c_void_p, wt.DWORD, wt.DWORD, ctypes.POINTER(ctypes.c_size_t))
UpdateProcThreadAttribute = _fn("UpdateProcThreadAttribute", wt.BOOL, ctypes.c_void_p, wt.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p)
DeleteProcThreadAttributeList = _fn("DeleteProcThreadAttributeList", None, ctypes.c_void_p)
CreateProcessW = _fn("CreateProcessW", wt.BOOL, wt.LPCWSTR, wt.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wt.BOOL, wt.DWORD, ctypes.c_void_p, wt.LPCWSTR, ctypes.c_void_p, ctypes.POINTER(PROCESS_INFORMATION))
ResumeThread = _fn("ResumeThread", wt.DWORD, wt.HANDLE)
WaitForSingleObject = _fn("WaitForSingleObject", wt.DWORD, wt.HANDLE, wt.DWORD)
GetExitCodeProcess = _fn("GetExitCodeProcess", wt.BOOL, wt.HANDLE, ctypes.POINTER(wt.DWORD))
TerminateProcess = _fn("TerminateProcess", wt.BOOL, wt.HANDLE, wt.UINT)
CloseHandle = _fn("CloseHandle", wt.BOOL, wt.HANDLE)
CreateJobObjectW = _fn("CreateJobObjectW", wt.HANDLE, ctypes.c_void_p, wt.LPCWSTR)
SetInformationJobObject = _fn("SetInformationJobObject", wt.BOOL, wt.HANDLE, ctypes.c_int, ctypes.c_void_p, wt.DWORD)
AssignProcessToJobObject = _fn("AssignProcessToJobObject", wt.BOOL, wt.HANDLE, wt.HANDLE)

_out_lock = threading.Lock()


def send(kind, payload=b""):
    data = struct.pack(">BI", kind, len(payload)) + payload
    with _out_lock:
        view = memoryview(data)
        while view:
            n = os.write(1, view)
            view = view[n:]


def read_exact(fd, n):
    buf = b""
    while len(buf) < n:
        chunk = os.read(fd, n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def fail(msg, code=1):
    sys.stderr.write("conpty: " + msg + "\n")
    sys.stderr.flush()
    sys.exit(code)


def clamp(v, lo, hi):
    return max(lo, min(hi, int(v)))


def main():
    # Console Ctrl+C belongs to the hub; the bridge stops only via KILL or stdin EOF.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, signal.SIG_IGN)
    msvcrt.setmode(0, os.O_BINARY)
    msvcrt.setmode(1, os.O_BINARY)

    if len(sys.argv) != 3 or sys.argv[1] != "--spec":
        fail("usage: conpty.py --spec <base64 json>", 2)
    spec = json.loads(base64.urlsafe_b64decode(sys.argv[2] + "=" * (-len(sys.argv[2]) % 4)))
    cols = clamp(spec.get("cols", 80), 2, 1000)
    rows = clamp(spec.get("rows", 24), 2, 1000)

    in_read, in_write = wt.HANDLE(), wt.HANDLE()
    out_read, out_write = wt.HANDLE(), wt.HANDLE()
    if not CreatePipe(ctypes.byref(in_read), ctypes.byref(in_write), None, 0) or \
       not CreatePipe(ctypes.byref(out_read), ctypes.byref(out_write), None, 0):
        fail("CreatePipe failed: %d" % ctypes.get_last_error())

    hpc = HPCON()
    hr = CreatePseudoConsole(COORD(cols, rows), in_read, out_write, 0, ctypes.byref(hpc))
    if hr != 0:
        fail("CreatePseudoConsole failed: 0x%08x" % (hr & 0xFFFFFFFF))
    # The pseudo console holds its own copies of these ends.
    CloseHandle(in_read)
    CloseHandle(out_write)

    size = ctypes.c_size_t(0)
    InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
    attr_buf = ctypes.create_string_buffer(size.value)
    if not InitializeProcThreadAttributeList(attr_buf, 1, 0, ctypes.byref(size)):
        fail("InitializeProcThreadAttributeList failed: %d" % ctypes.get_last_error())
    if not UpdateProcThreadAttribute(attr_buf, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                                     ctypes.c_void_p(hpc.value), ctypes.sizeof(HPCON), None, None):
        fail("UpdateProcThreadAttribute failed: %d" % ctypes.get_last_error())

    si = STARTUPINFOEXW()
    si.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEXW)
    # Null std handles stop the child from inheriting the bridge's pipes to the hub;
    # it gets the pseudo console's handles instead.
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES
    si.lpAttributeList = ctypes.cast(attr_buf, ctypes.c_void_p)

    pi = PROCESS_INFORMATION()
    cmdline = ctypes.create_unicode_buffer(spec["cmd"])
    flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED
    if not CreateProcessW(None, cmdline, None, None, False, flags, None, None,
                          ctypes.byref(si), ctypes.byref(pi)):
        err = ctypes.get_last_error()
        ClosePseudoConsole(hpc)
        fail("CreateProcessW failed (%d) for: %s" % (err, spec["cmd"]))

    job = CreateJobObjectW(None, None)
    if job:
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                                ctypes.byref(info), ctypes.sizeof(info))
        AssignProcessToJobObject(job, pi.hProcess)
    ResumeThread(pi.hThread)
    CloseHandle(pi.hThread)
    DeleteProcThreadAttributeList(attr_buf)

    in_fd = msvcrt.open_osfhandle(in_write.value, os.O_WRONLY | os.O_BINARY)
    out_fd = msvcrt.open_osfhandle(out_read.value, os.O_RDONLY | os.O_BINARY)
    send(T_READY, struct.pack(">I", pi.dwProcessId))

    def pump_output():
        while True:
            try:
                chunk = os.read(out_fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            send(T_OUTPUT, chunk)

    def pump_input():
        while True:
            head = read_exact(0, 5)
            if head is None:
                break  # hub is gone
            kind, length = struct.unpack(">BI", head)
            payload = read_exact(0, length) if length else b""
            if payload is None:
                break
            if kind == T_INPUT:
                try:
                    os.write(in_fd, payload)
                except OSError:
                    pass
            elif kind == T_RESIZE and length == 4:
                c, r = struct.unpack(">HH", payload)
                ResizePseudoConsole(hpc, COORD(clamp(c, 2, 1000), clamp(r, 2, 1000)))
            elif kind == T_KILL:
                break
        TerminateProcess(pi.hProcess, 1)

    reader = threading.Thread(target=pump_output, daemon=True)
    writer = threading.Thread(target=pump_input, daemon=True)
    reader.start()
    writer.start()

    while WaitForSingleObject(pi.hProcess, 200) != WAIT_OBJECT_0:
        pass
    code = wt.DWORD(0)
    GetExitCodeProcess(pi.hProcess, ctypes.byref(code))

    # Closing the pseudo console flushes the last output and ends the reader.
    closer = threading.Thread(target=ClosePseudoConsole, args=(hpc,), daemon=True)
    closer.start()
    reader.join(timeout=3)
    send(T_EXIT, struct.pack(">i", ctypes.c_int32(code.value).value))
    os._exit(0)


if __name__ == "__main__":
    main()
