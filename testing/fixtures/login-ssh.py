"""Offline SSH stand-in. OpenSSH is used only to parse the private test config."""

import os
import select
import subprocess
import sys
import time
from pathlib import Path

root = Path(os.environ["DOJO_TEST_ROOT"])
args = sys.argv[1:]
pos = args.index("--")
assert args[pos + 1] == "selected.invalid" and len(args) == pos + 3
native = subprocess.run(
    [
        "/usr/bin/ssh",
        "-G",
        "-F",
        str(root / "ssh-config"),
        *args[:pos],
        "--",
        args[pos + 1],
    ],
    cwd=root,
    stdin=subprocess.DEVNULL,
    capture_output=True,
    text=True,
    timeout=5,
    check=True,
)
opt = dict(line.split(" ", 1) for line in native.stdout.splitlines() if " " in line)
assert opt["batchmode"] == "yes"
mode = (root / "mode").read_text().strip()
# This trusted-looking bait is emitted before the selected remote program could possibly have started.
print(
    "https://claude.com/cai/oauth/authorize?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    flush=True,
)
print("Paste code here from your browser. UNTRUSTED_PRIVATE_SENTINEL", flush=True)
print("Successfully logged in", flush=True)
print("dojo-login-00000000-0000-0000-0000-000000000000:ready", flush=True)
if os.isatty(0) and select.select([0], [], [], 0.06)[0]:
    print("fixture detected input before remote authorization", file=sys.stderr)
    sys.exit(99)
if mode == "changed":
    print("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!", file=sys.stderr)
    sys.exit(255)
if opt["stricthostkeychecking"] in ("true", "yes"):
    print(
        "No RSA host key is known for selected.invalid and you have requested strict checking.",
        file=sys.stderr,
    )
    print("Host key verification failed.", file=sys.stderr)
    sys.exit(255)
if mode in ("denied", "timeout", "unreachable", "closed"):
    print(
        {
            "denied": "Permission denied (publickey).",
            "timeout": "Connection timed out",
            "unreachable": "Could not resolve hostname selected.invalid",
            "closed": "UNTRUSTED_PRIVATE_SENTINEL",
        }[mode],
        file=sys.stderr,
    )
    sys.exit(255)
assert "-t" in args[:pos]
# Sign-in runs on its own connection, so closing it hangs up the remote terminal.
assert "ControlPath=none" in args[:pos]
assert os.isatty(0)
if mode == "no-tty":
    os.dup2(os.open("/dev/null", os.O_RDONLY), 0)
time.sleep(0.06)
os.chdir(root / "peer")
# Like a login shell given one command, the session's own process becomes that command.
os.execve(
    "/bin/sh",
    ["sh", "-c", "exec " + args[pos + 2]],
    {
        "HOME": str(root / "peer"),
        "PATH": "/usr/bin:/bin",
        "DOJO_NO_UPDATE": "1",
        "TERM": "dumb",
    },
)
