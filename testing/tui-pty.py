"""Exercise the compiled dashboard in a real PTY with a private daemon and provider."""

import codecs
import fcntl
import json
import os
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import unicodedata
from pathlib import Path

ENTER = b"\x1b[?1049h"
LEAVE = b"\x1b[?1049l"
ROW = re.compile(r"\x1b\[(\d+);1H(.*?)\x1b\[0m\x1b\[K", re.S)
SGR = re.compile(r"\x1b\[[0-9;]*m")
SESSION = "11111111-1111-4111-8111-111111111111"


class Terminal:
    def __init__(self, binary, home, height=32, width=116):
        self.master, self.slave = os.openpty()
        self.original = termios.tcgetattr(self.slave)
        self.resize(height, width)
        env = {
            "HOME": str(home),
            "PATH": "/usr/bin:/bin",
            "TERM": "xterm-256color",
            "SHELL": str(home / ".local/bin/fixture-shell"),
            "LANG": "en_US.UTF-8",
            "DOJO_NO_UPDATE": "1",
            "DOJO_TMUX_SOCKET": "dojo-tui-" + str(os.getpid()),
        }
        self.proc = subprocess.Popen(
            [binary],
            stdin=self.slave,
            stdout=self.slave,
            stderr=self.slave,
            env=env,
            cwd=home,
            start_new_session=True,
        )
        self.raw = bytearray()
        self.rows = {}
        self.decoder = codecs.getincrementaldecoder("utf8")("replace")
        self.pending = ""

    def resize(self, height, width):
        self.height, self.width = height, width
        fcntl.ioctl(
            self.slave, termios.TIOCSWINSZ, struct.pack("HHHH", height, width, 0, 0)
        )
        if hasattr(self, "proc"):
            before = len(self.raw)
            self.rows.clear()
            os.kill(self.proc.pid, signal.SIGWINCH)
            self.until(
                lambda: b"\x1b[2J" in self.raw[before:] and height in self.rows,
                "Resized frame did not complete",
            )

    def pump(self, seconds):
        ready, _, _ = select.select([self.master], [], [], seconds)
        if not ready:
            return
        chunk = os.read(self.master, 65_536)
        self.raw.extend(chunk)
        self.pending += self.decoder.decode(chunk)
        last = 0
        for match in ROW.finditer(self.pending):
            if "\x1b[2J" in self.pending[last : match.start()]:
                self.rows.clear()
            self.rows[int(match[1])] = SGR.sub("", match[2])
            last = match.end()
        self.pending = self.pending[last:]

    def until(self, condition, why):
        deadline = time.monotonic() + 5
        while not condition() and time.monotonic() < deadline:
            self.pump(0.04)
        if not condition():
            raise AssertionError(why + "\n" + "\n".join(self.rows.values())[:4500])

    def busy(self):
        # The independent activity cell in the bottom-right corner.
        return self.rows.get(self.height, "").rstrip().endswith(("|", "/", "-", "\\", "*"))

    def settle(self):
        # Wait until drawing pauses for 0.25s, so animations have finished even on slow runners.
        deadline = time.monotonic() + 5
        while select.select([self.master], [], [], 0.25)[0]:
            self.pump(0)
            assert time.monotonic() < deadline, "Screen never settled"

    def redraws(self, seconds):
        # Rows drawn during `seconds`, apart from the activity cell, which slow reads may toggle.
        start, cell = len(self.raw), self.width - 2
        footer = self.rows.get(self.height, "")
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.pump(0.02)
        drawn = [(int(y), SGR.sub("", line)) for y, line in ROW.findall(self.raw[start:].decode("utf8", "replace"))]
        return [
            (y, line) for y, line in drawn
            if y != self.height or line[:cell] + line[cell + 1 :] != footer[:cell] + footer[cell + 1 :]
        ]

    def label(self, word, last=False, roster=False):
        hits = [
            (r, s.index(word))
            for r, s in sorted(self.rows.items())
            if word in s and (not roster or s.index(word) < self.width // 2)
        ]
        return (hits[-1] if last else hits[0]) if hits else None

    def wait_text(self, word):
        self.until(lambda: self.label(word), "Missing " + word)
        # A PTY can split one frame across several reads.
        until = time.monotonic() + 0.08
        while (
            time.monotonic() < until and select.select([self.master], [], [], 0.012)[0]
        ):
            self.pump(0)
        self.until(lambda: self.label(word), "Missing " + word)

    def send(self, value):
        os.write(self.master, value)

    def pointer(self, word, code=0, last=False, roster=False):
        self.wait_text(word)
        self.until(
            lambda: self.label(word, last, roster), "Missing pointer target " + word
        )
        y, start = self.label(word, last, roster)
        self.point(y, start, code)

    def point(self, y, start, code=0):
        x = 1 + sum(
            0
            if unicodedata.combining(c)
            else 2
            if unicodedata.east_asian_width(c) in ("W", "F")
            else 1
            for c in self.rows[y][:start]
        )
        self.send(f"\x1b[<{code};{x};{y}M".encode())
        if code == 0:
            self.send(f"\x1b[<0;{x};{y}m".encode())

    def click(self, word, last=False, roster=False):
        self.pointer(word, last=last, roster=roster)

    def relation(self, label, manage=False, qualifier=None):
        def match():
            for y, row in self.rows.items():
                button = row.rfind("Manage")
                if button >= 0 and (
                    not qualifier or qualifier in self.rows.get(y + 1, "")
                ):
                    at = row.rfind(label, 0, button)
                    if at >= 0:
                        return (y, button if manage else at)

        self.until(match, "Missing relationship target " + label)
        self.point(*match())

    def select_identity(self, email):
        self.click(email, roster=True)
        self.until(
            lambda: (
                any(
                    email in (line[self.width // 2 :] if self.width >= 94 else line)
                    for line in self.rows.values()
                )
                and self.label("Manage")
            ),
            "Account inspector hasn't changed to " + email,
        )

    def open_profile(self, email, host):
        self.send(b"1")
        self.wait_text("Account status")
        self.select_identity(email)
        self.relation(host, manage=True)
        self.wait_text("CLI sign-in")

    def finish(self):
        self.until(lambda: self.proc.poll() is not None, "Dashboard failed to exit")
        while select.select([self.master], [], [], 0.02)[0]:
            self.pump(0)
        for sequence in [
            LEAVE,
            b"\x1b[?1003l",
            b"\x1b[?1006l",
            b"\x1b[?2004l",
            b"\x1b[?25h",
        ]:
            assert sequence in self.raw, sequence
        assert self.raw.count(ENTER) == self.raw.count(LEAVE)
        restored = termios.tcgetattr(self.slave)
        assert restored == self.original, (restored, self.original)

    def close(self):
        if self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGKILL)
        self.proc.wait(timeout=3)
        os.close(self.slave)
        os.close(self.master)


def fixture(home, session_rows=None):
    directory = home / ".dojo" / "daemon"
    directory.mkdir(parents=True)
    profile = home / ".dojo" / "claude" / "work" / "config"
    profile.mkdir(parents=True)
    (home / ".dojo/config.toml").write_text(
        'hosts = ["fixture-a", "fixture-b"]\nhostFolder = '
        + json.dumps(str(home))
        + '\n[[accounts]]\ntool="claude"\nname="work"\nemail="work@example.invalid"\n'
        + '[[accounts]]\ntool="codex"\nname="studio"\nemail="studio@example.invalid"\n'
    )
    bin_dir = home / ".local/bin"
    bin_dir.mkdir(parents=True)
    (home / ".ssh").mkdir(mode=0o700)
    (home / ".ssh/config").write_text("Host preview-pilot ready-pilot *.invalid\n")
    (home / ".ssh/config").chmod(0o600)
    ssh = bin_dir / "ssh"
    ssh.write_text("""#!/bin/sh
case "$*" in
  *" -- preview-pilot "*"uname -sm"*) touch "$HOME/pilot-checked"; uname -sm; if test -f "$HOME/pilot-changed"; then echo 1.0.0; else echo missing; fi; exit 0;;
  *" -- ready-pilot "*"uname -sm"*) uname -sm; cat "$HOME/ready-version.json"; exit 0;;
  *" -- ready-pilot "*"_pair-display"*"desktop"*) cat "$HOME/fake-pair.json"; exit 0;;
  *" -- ready-pilot "*"_pair-display"*"phone"*) cat "$HOME/fake-pair.json"; exit 0;;
  *" -- ready-pilot "*"--json status"*) cat "$HOME/ready-pilot.json"; exit 0;;
  *" -- ready-pilot "*"session list"*) echo '{"host":"ready-pilot","live":[],"recent":[]}'; exit 0;;
  *" -- fixture-a true") touch "$HOME/reconnect-tried";;
esac
exit 255
""")
    ssh.chmod(0o700)
    for exe in ("scp", "gh", "curl"):
        shim = bin_dir / exe
        shim.write_text('#!/bin/sh\ntouch "$HOME/unexpected-transport"\nexit 99\n')
        shim.chmod(0o700)
    shell = bin_dir / "fixture-shell"
    shell.write_text(
        "#!"
        + sys.executable
        + "\nimport os,termios\nfrom pathlib import Path\nflags=termios.tcgetattr(0)[3]\nPath(os.environ['HOME'],'terminal-handoff').write_text(str(bool(flags & termios.ICANON and flags & termios.ECHO)))\ninput()\n"
    )
    shell.chmod(0o700)
    probe = Path(__file__).resolve().parent / "fixtures" / "dashboard-provider.py"
    for provider in ("claude", "codex", "xdg-open"):
        target = bin_dir / provider
        target.write_text("#!" + sys.executable + "\n" + probe.read_text())
        target.chmod(0o700)
    now = time.time()

    def stamp(after=0):
        return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(now + after))

    accounts = [
        {
            "tool": "claude",
            "name": "work",
            "email": "work@example.invalid",
            "auth": "signed_in",
            "server": {"state": "running"},
            "usage": {
                "source": "claude-status-line",
                "observedAt": stamp(),
                "fiveHour": {"percent": 73, "resetsAt": stamp(5 * 3600)},
                "sevenDay": {"percent": 31, "resetsAt": stamp(7 * 86400)},
            },
            "sessions": {"live": 1, "waiting": 1},
        },
        {
            "tool": "codex",
            "name": "studio",
            "email": "studio@example.invalid",
            "auth": "signed_in",
            "server": {"state": "running"},
            "sessions": {"live": 0, "waiting": 0},
        },
    ]
    status = {
        "schema": 1,
        "host": "fixture",
        "daemon": {"pid": os.getpid(), "product": "dojo", "version": json.loads((Path(__file__).resolve().parents[1] / "apps/cli/package.json").read_text())["version"]},
        "accounts": accounts,
        "updatedAt": stamp(),
    }
    peer = json.loads(json.dumps(status))
    peer["host"] = "ready-pilot"
    peer["accounts"] = [peer["accounts"][1]]
    peer["accounts"][0]["server"] = {
        "state": "running", "relay": "connected", "environmentId": "test-only-relay"
    }
    (home / "ready-pilot.json").write_text(json.dumps(peer))
    (home / "ready-version.json").write_text(json.dumps({
        "product": peer["daemon"]["product"], "version": peer["daemon"]["version"],
    }) + "\n")
    (home / "fake-pair.json").write_text(json.dumps({
        "ok": True, "value": {"code": "DUMMY-PAIR", "expiresAt": int(time.time() * 1000) + 300_000}
    }))
    live = {
        "tool": "claude",
        "account": "work",
        "id": SESSION,
        "name": "review\x1b]2;fixture-title\x07",
        "remoteName": None,
        "cwd": str(home),
        "branch": None,
        "status": "waiting",
        "detail": "Awaiting input",
        "startedAt": status["updatedAt"],
        "updatedAt": status["updatedAt"],
        "pid": 42,
        "processVerified": True,
        "tmux": None,
        "link": None,
        "linkKind": None,
        "remoteHost": None,
        "machine": "fixture",
    }
    calls = []
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(str(directory / "control.sock"))
    listener.listen()

    def serve():
        while True:
            try:
                with listener.accept()[0] as peer:
                    peer.settimeout(2)
                    data = peer.makefile("rb").readline(65536)
                    if not data:
                        continue
                    msg = json.loads(data)
                    calls.append(msg["method"])
                    if msg["method"] == "status" and (home / "hold-status").exists():
                        (home / "pending-status").touch()
                        deadline = time.monotonic() + 3
                        while (home / "hold-status").exists() and time.monotonic() < deadline:
                            time.sleep(0.01)
                    if (
                        msg["method"] == "sessions/list"
                        and (home / "hold-session").exists()
                    ):
                        (home / "pending-session").touch()
                        deadline = time.monotonic() + 4
                        while (
                            not (home / "release-session").exists()
                            and time.monotonic() < deadline
                        ):
                            time.sleep(0.015)
                        live["pid"] = 43
                        (home / "hold-session").unlink()
                    result = (
                        {
                            "host": "fixture",
                            "live": [live] if session_rows is None else session_rows,
                            "recent": [],
                            "unavailable": [],
                        }
                        if msg["method"] == "sessions/list"
                        else status
                    )
                    peer.sendall(
                        json.dumps({"ok": True, "result": result}).encode() + b"\n"
                    )
            except (BrokenPipeError, ConnectionResetError, socket.timeout):
                continue
            except OSError:
                return

    threading.Thread(target=serve, daemon=True).start()
    return listener, calls, accounts


def run(binary):
    with tempfile.TemporaryDirectory(prefix="dojo-tui-", dir="/tmp") as root:
        home = Path(root)
        listener, calls, accounts = fixture(home)
        term = Terminal(binary, home)
        try:
            term.wait_text("work")
            term.wait_text("73%")
            assert term.label("[q] Quit") and not term.label("Working")
            term.click("Info")
            term.wait_text("About Dojo")
            term.wait_text("x.com/mikescornz")
            term.until(
                lambda: any("Made by" in row and "scornz" in row for row in term.rows.values()),
                "About did not show measured author information",
            )
            before_logo = len(term.raw)
            def art_frames():
                logo_rows = [SGR.sub("", line) for _, line in ROW.findall(term.raw[before_logo:].decode("utf8","replace"))]
                return len({line for line in logo_rows if "." in line or "#" in line or "@" in line})
            term.until(lambda: art_frames() > 2, "About art did not animate")
            term.send(b"\x1b")
            term.until(lambda: not term.label("About Dojo"), "About did not close")
            term.send(b"p")
            term.wait_text("Problems")
            term.wait_text("fixture-a")
            term.wait_text("Unreachable. Check that ssh fixture-a works.")
            assert term.label("[Esc] Back")
            term.send(b"\x1b")
            term.until(lambda: not term.label("Unreachable. Check"), "Problems did not close")
            assert ENTER in term.raw and b"\x1b[?1006h" in term.raw
            term.settle()
            assert not term.redraws(0.25), "Idle screen repainted"
            old = len(term.raw)
            term.pointer("Refresh", 35)
            term.until(
                lambda: len(term.raw) > old, "Mouse hover did not update the control"
            )
            before = len(term.raw)
            accounts[0]["usage"]["fiveHour"]["percent"] = 97
            term.send(b"r")
            term.wait_text("97%")
            def meter_frames():
                meters = {}
                for row, text in ROW.findall(term.raw[before:].decode("utf8", "replace")):
                    visible = SGR.sub("", text)
                    if "░" in visible or "█" in visible:
                        meters.setdefault(row, set()).add(visible)
                return max(map(len, meters.values()), default=0)
            term.until(lambda: meter_frames() >= 3, "No differential quota animation")
            term.settle()
            assert b"\x1b[2J" not in term.raw[before:], "Quota animation cleared the screen"
            term.click("All hosts")
            term.wait_text("Choose host scope")
            term.click("fixture · local", True)
            term.wait_text("This machine")
            term.click("Waiting")
            term.wait_text("review")
            term.click("Overview")
            term.wait_text("Account status")
            term.wait_text("work@example.invalid")
            term.pointer("work", 65, roster=True)
            term.until(
                lambda: any(
                    "studio@example.invalid" in row[term.width // 2 :]
                    for row in term.rows.values()
                ),
                "Wheel did not select the Codex row",
            )
            term.pointer("studio", 64, roster=True)
            term.wait_text("work@example.invalid")
            # The add form has no name field: dojo names the account by its email.
            sheet = lambda: term.label("╭─ Add account")
            term.send(b"a")
            term.until(sheet, "The add form did not open")
            assert not term.label("Account name")
            term.send(b"\x1b[B\r")
            term.until(
                lambda: term.label("╭─ Host ") and not sheet(),
                "Down from Provider did not open the Host picker",
            )
            term.send(b"\x1b")
            term.until(sheet, "Escape did not return to the add form")
            term.send(b"\x1b[A\r")
            term.until(
                lambda: not sheet() and term.label("╭─ Provider "),
                "Up did not return to Provider",
            )
            term.send(b"\t\r")
            term.until(
                lambda: term.label("╭─ Host ") and term.label("fixture · local"),
                "Tab was trapped in the open Provider picker",
            )
            term.send(b"\x1b")
            term.until(sheet, "Escape did not return to the add form")
            term.click("Claude", True)
            term.wait_text("Codex")
            term.click("Codex", True)
            term.until(sheet, "Choosing a provider did not return to the add form")
            term.click("Cancel", True)
            term.until(lambda: not sheet(), "Modal did not cancel")
            term.resize(24, 80)
            term.wait_text("studio")
            term.send(b"1")
            term.wait_text("Account status")
            term.click("work", roster=True)
            term.wait_text("Back")
            term.click("Back")
            term.until(
                lambda: not term.label("Back") and term.label("studio"),
                "Mouse Back did not restore the roster",
            )
            term.send(b"\r")
            term.wait_text("Back")
            term.send(b"\x1b")
            term.until(
                lambda: not term.label("Back") and term.label("studio"),
                "Escape did not restore the roster",
            )
            term.resize(32, 116)
            term.click("Sessions")
            term.wait_text("review")
            assert b"\x1b]2;fixture-title" not in term.raw
            term.click("review", roster=True)
            (home / "hold-session").touch()
            term.send(b"r")
            term.until(
                lambda: (home / "pending-session").exists(),
                "No in-flight session refresh",
            )
            term.click("Close session")
            term.wait_text("Cancel")
            # The held read lights the activity cell, which clears once the changed list is applied.
            term.until(term.busy, "Held session read did not show activity")
            (home / "release-session").touch()
            term.until(lambda: not term.busy(), "Updated source was not applied")
            term.click("Close session", True)
            term.wait_text("session changed")
            term.click("Cancel", True)
            assert "sessions/close" not in calls
            accounts.extend(
                {
                    "tool": "codex",
                    "name": f"extra-{i:02}",
                    "server": {"state": "running"},
                }
                for i in range(25)
            )
            term.click("Hosts")
            term.send(b"r")
            term.wait_text("More")
            term.settle()
            underline = next(y for y, row in term.rows.items() if "━" in row)
            steady = term.rows[underline]
            before_wheel = len(term.raw)
            term.pointer("fixture · local", 65, roster=True)
            term.until(
                lambda: not term.label("More"),
                "Host roster wheel did not select the offline peer",
            )
            term.pointer("Hosts", 64)
            until = time.monotonic() + 0.25
            while time.monotonic() < until:
                term.pump(0.025)
            assert not term.label("More"), (
                "Wheel over Hosts tab changed the selected host"
            )
            nav_changes = [
                SGR.sub("", line)
                for row, line in ROW.findall(
                    term.raw[before_wheel:].decode("utf8", "replace")
                )
                if int(row) == underline
            ]
            assert all(line == steady for line in nav_changes), (
                "Hosts underline changed while scrolling"
            )
            term.pointer("fixture-b", 64, roster=True)
            term.wait_text("More")
            initial_fields = {line for line in term.rows.values() if "extra-" in line}
            assert initial_fields and not term.label("Earlier")
            term.pointer("Details", 65, last=True)
            term.wait_text("Earlier")
            scrolled_fields = {line for line in term.rows.values() if "extra-" in line}
            assert scrolled_fields - initial_fields, (
                "Inspector wheel did not reveal more fields"
            )
            assert term.label("fixture · local", roster=True), (
                "Inspector wheel changed the host selection"
            )
            term.pointer("Details", 64, last=True)
            term.until(
                lambda: not term.label("Earlier"),
                "Inspector failed to scroll back to its beginning",
            )
            term.click("fixture-a", roster=True)
            term.click("Reconnect")
            term.wait_text("SSH could not connect to fixture-a.")
            assert (home / "reconnect-tried").exists()
            term.click("Add host")
            term.wait_text("SSH host alias")
            term.send(b"quick-split")
            term.wait_text("quick-split")
            assert not term.label("About Dojo") and not term.label("Preferences")
            term.send(b"\x1b")
            term.wait_text("Machines")
            term.click("Add host")
            term.wait_text("SSH host alias")
            assert not (home / "pilot-checked").exists()
            term.click("Choose alias")
            term.wait_text("Choose SSH alias")
            assert not term.label("*.invalid")
            term.click("preview-pilot")
            assert not (home / "pilot-checked").exists()
            term.click("Check host")
            term.wait_text("Install and connect")
            assert not (home / "installed-preview-host").exists()
            if not term.label("Local release folder"):
                term.click("Change release source")
            term.wait_text("Local release folder")
            (home / "pilot-changed").touch()
            term.send(b"\x1b[200~~/pilot room\x1b[201~\r")
            term.wait_text("changed after the check")
            assert not (home / "unexpected-transport").exists()
            (home / "pilot-changed").unlink()
            term.send(b"\x1b")
            term.click("Add host")
            term.wait_text("SSH host alias")
            term.send(b"ready-pilot\r")
            term.wait_text("Connect · ready-pilot")
            assert "ready-pilot" not in (home / ".dojo/config.toml").read_text()
            term.click("Connect", last=True)
            term.wait_text("ready-pilot added.")
            term.wait_text("SSH host")
            term.wait_text("Accounts on this host")
            term.relation("studio@example.invalid", manage=True)
            term.wait_text("Pair device")
            assert "ready-pilot" in (home / ".dojo/config.toml").read_text()
            assert not (home / "unexpected-transport").exists()
            term.click("Pair device")
            term.wait_text("Pair a device")
            assert not term.label("DUMMY-PAIR")
            term.click("Desktop code")
            term.wait_text("DUMMY-PAIR")
            term.send(b"\x1b")
            term.until(lambda: not term.label("DUMMY-PAIR"), "Pairing code stayed visible after close")
            term.click("Pair device")
            term.click("Phone QR")
            term.wait_text("Scan this code")
            assert b"chatgpt.com/codex/pair" not in term.raw
            term.send(b"\x1b")
            term.until(
                lambda: not term.label("Scan this code"),
                "Phone QR stayed visible after close",
            )

            del accounts[2:]
            term.send(b"r")
            term.open_profile("work@example.invalid", "fixture · local")
            baseline_enter = term.raw.count(ENTER)
            accounts[0]["rcConsent"] = False
            term.click("Sign in")
            term.wait_text("Browser return code")
            term.send(b"\x1b[200~SYNTHETIC_DOJO_BROWSER_RETURN\x1b[201~")
            term.wait_text("•••")
            term.send(b"\r")
            term.wait_text("Sign-in completed.")
            # A Claude sign-in goes straight on to its Remote Control step.
            term.wait_text("claude.ai/code")
            term.wait_text("Not now")
            term.send(b"\x1b")
            term.until(lambda: not term.label("claude.ai/code"), "Remote Control question stayed open")
            del accounts[0]["rcConsent"]
            assert b"SYNTHETIC_DOJO_BROWSER_RETURN" not in term.raw
            (home / "test-untrusted-link").touch()
            term.click("Sign in")
            term.until(
                lambda: (home / "unsafe-prompt-ready").exists(),
                "Synthetic untrusted prompt was not emitted",
            )
            term.wait_text("Cancel")
            assert not any(
                term.label(action)
                for action in (
                    "Open browser",
                    "Copy sign-in link",
                    "Browser return code",
                    "Submit code",
                )
            )
            term.send(b"\x1b")
            term.wait_text("Sign-in canceled.")
            (home / "test-untrusted-link").unlink()
            assert term.raw.count(ENTER) == baseline_enter, "Sign-in left the dashboard"

            term.open_profile("studio@example.invalid", "fixture · local")
            term.click("Sign in")
            term.wait_text("TEST-ONLY")
            term.wait_text("Open browser")
            if sys.platform.startswith("linux"):
                assert b"\x1b]52;c;" not in term.raw
                term.click("Copy code")
                term.until(
                    lambda: b"\x1b]52;c;VEVTVC1PTkxZ\x07" in term.raw,
                    "User-requested copy did not send the synthetic device code",
                )
                term.click("Open browser")
                term.until(
                    lambda: (home / "opened-trusted-device-site").exists(),
                    "Trusted device site did not open",
                )
            (home / "approve-codex").touch()
            term.wait_text("Sign-in completed.")
            term.until(
                lambda: not term.label("TEST-ONLY"),
                "Completed device code still displayed",
            )
            assert not (home / "paired-by-login").exists()
            assert term.proc.poll() is None and term.raw.count(ENTER) == baseline_enter
            (home / "approve-codex").unlink()
            term.click("Sign in")
            term.wait_text("TEST-ONLY")
            term.send(b"\x1b")
            term.wait_text("Sign-in canceled.")
            term.until(
                lambda: not (home / "device-login-active").exists(),
                "Canceled provider is still running",
            )
            assert not term.label("TEST-ONLY")
            assert b"UNTRUSTED_FIXTURE_OUTPUT" not in term.raw
            for state_file in (home / ".dojo").rglob("*"):
                if state_file.is_file() and state_file.suffix in {
                    ".json",
                    ".toml",
                    ".log",
                }:
                    state = state_file.read_bytes()
                    assert all(
                        value not in state
                        for value in (
                            b"SYNTHETIC_DOJO_BROWSER_RETURN",
                            b"TEST-ONLY",
                            b"UNTRUSTED_FIXTURE_OUTPUT",
                        )
                    )
            if sys.platform.startswith("linux"):
                term.click("Open terminal")
                term.until(
                    lambda: (home / "terminal-handoff").exists(),
                    "Terminal was not handed to the native shell",
                )
                assert (home / "terminal-handoff").read_text() == "True"
                term.send(b"\n")
                term.until(
                    lambda: term.raw.count(ENTER) > baseline_enter,
                    "Dashboard did not restore after the native shell returned",
                )
            term.send(b"q")
            term.finish()
        finally:
            term.close()
        for key in [b"\x1b", b"\x03", None]:
            term = Terminal(binary, home)
            try:
                term.wait_text("work")
                if key is None:
                    os.kill(term.proc.pid, signal.SIGTERM)
                else:
                    term.send(key)
                term.finish()
            finally:
                term.close()
        listener.close()
    first_run(binary)
    first_install_with_adopted_account(binary)
    refresh_and_scroll(binary)
    rc_projects(binary)
    print(
        "PASS compiled dashboard keyboard, mouse, resize, quota animation, idle behavior, modal cancellation, guided provider success/cancellation, Remote Control question after Claude sign-in, private input, native shell handoff and terminal restoration"
    )


def snug(term):
    """The guide panel fits its step, so it never shows two blank rows in a row."""
    blank = [y for y, row in term.rows.items() if re.fullmatch(r" *│ +│ *", row)]
    return bool(blank) and not any(y + 1 in blank for y in blank)


def first_run(binary):
    with tempfile.TemporaryDirectory(prefix="dojo-welcome-", dir="/tmp") as root:
        home = Path(root)
        term = Terminal(binary, home, height=24, width=80)
        try:
            term.wait_text("Welcome to Dojo")
            term.wait_text("1 of 4")
            assert term.label("▄▀▀▀█ ▄▀▀▀▄") and term.label("[Esc] Close")
            before_logo = len(term.raw)
            term.until(lambda: "•" in SGR.sub("", term.raw[before_logo:].decode("utf8", "replace")), "Logo badges did not move")
            term.until(lambda: term.label("│ ● ● │───────│ ● ● │"), "Logo did not settle")
            term.until(lambda: snug(term), "Guide panel has empty rows")
            assert not term.redraws(0.3), "Settled logo repainted"
            term.send(b"\r")
            term.wait_text("2 of 4")
            term.wait_text("found no Claude or Codex sign-ins")
            term.until(lambda: snug(term), "Guide panel has empty rows")
            term.send(b"\x1b[D")
            term.wait_text("1 of 4")
            term.send(b"\x1b[C")
            term.wait_text("Accounts on this machine")
            term.click("Add account", last=True)
            term.wait_text("╭─ Add account")
            assert not term.label("2 of 4")
            term.send(b"\x1b")
            term.wait_text("2 of 4")
            assert not term.label("╭─ Add account")
            term.click("Next")
            term.wait_text("Other machines")
            term.wait_text("Connected")
            term.click("Back")
            term.wait_text("2 of 4")
            term.send(b"\r")
            term.wait_text("3 of 4")
            term.send(b"\r")
            term.wait_text("4 of 4")
            term.wait_text("Overview, Sessions, Hosts")
            term.wait_text("Settings → Get started")
            term.until(lambda: snug(term), "Guide panel has empty rows")
            term.send(b"\x1b[C")
            term.pump(0.2)
            assert term.label("4 of 4"), "Right arrow left the last step"
            term.click("Go to dashboard")
            term.wait_text("No signed-in accounts yet. Press a to add one.")
            assert not term.label("4 of 4")
            term.click("View hosts")
            term.wait_text("Machines")
            term.wait_text("Press a to connect another machine over SSH.")
            term.send(b"q")
            term.finish()
        finally:
            term.close()
        term = Terminal(binary, home, height=24, width=80)
        try:
            term.wait_text("No signed-in accounts yet")
            assert not term.label("Welcome to Dojo")
            term.send(b"p")
            term.wait_text("No problems reported.")
            term.send(b"\x1b")
            term.send(b"s")
            term.wait_text("Automatic updates")
            term.wait_text("Get started")
            term.click("Automatic updates")
            term.wait_text("Automatic updates · Off")
            term.click("Reduced motion")
            term.wait_text("Reduced motion · On")
            term.click("Get started")
            term.wait_text("Welcome to Dojo")
            assert term.label("│ ● ● │───────│ ● ● │"), "Reduced motion did not start settled"
            assert not any("•" in row for row in term.rows.values())
            assert not term.redraws(0.4), "Reduced-motion welcome repainted"
            term.click("Next")
            term.wait_text("2 of 4")
            term.send(b"\x1b")
            term.until(lambda: not term.label("2 of 4"), "Escape did not close the guide")
            term.resize(14, 40)
            term.send(b"s")
            term.wait_text("Get started")
            term.click("Get started")
            term.wait_text("1 of 4")
            term.wait_text("Enlarge to see all")
            term.click("Next")
            term.wait_text("2 of 4")
            term.click("Back")
            term.wait_text("1 of 4")
            term.click("Skip")
            term.until(lambda: not term.label("1 of 4"), "Skip did not close the guide")
            term.send(b"q")
            term.finish()
        finally:
            term.close()


def first_install_with_adopted_account(binary):
    for choice in ("Keep established setup", "Close", "Connect and finish"):
        with tempfile.TemporaryDirectory(prefix="dojo-adopted-welcome-", dir="/tmp") as root:
            home = Path(root)
            listener, calls, accounts = fixture(home)
            accounts[:] = [
                {**accounts[0], "name": "main", "email": "adopted@example.invalid"}
            ]
            if choice == "Connect and finish":
                accounts[0]["rcConsent"] = False
            config = home / ".dojo/config.toml"
            config.write_text(
                'hosts = []\nhostFolder = ' + json.dumps(str(home))
                + '\n[[accounts]]\ntool = "claude"\nname = "main"\n'
                + ('\n[tui]\nwelcomePending = true\n' if choice != "Keep established setup" else "")
            )
            try:
                term = Terminal(binary, home, height=30, width=100)
                try:
                    if choice == "Keep established setup":
                        term.wait_text("73%")
                        term.pump(0.3)
                        assert not term.label("Welcome to Dojo")
                    elif choice == "Close":
                        term.wait_text("Welcome to Dojo")
                        term.send(b"\x1b")
                        term.until(lambda: not term.label("Welcome to Dojo"), "Escape did not close the guide")
                        term.wait_text("Account status")
                    else:
                        term.wait_text("Welcome to Dojo")
                        term.send(b"\r")
                        term.wait_text("Signed in as adopted@example.invalid · default")
                        term.wait_text("Control off")
                        term.wait_text("Enable Remote Control")
                        term.send(b"\r")
                        term.wait_text("SSH config")
                        term.wait_text("ready-pilot")
                        term.click("Connect a host")
                        term.wait_text("SSH host alias")
                        term.send(b"ready-pilot\r")
                        term.wait_text("Connect · ready-pilot")
                        term.click("Connect", last=True)
                        term.wait_text("ready-pilot added.")
                        term.wait_text("3 of 4")
                        term.until(
                            lambda: any("Connected" in row and "ready-pilot" in row for row in term.rows.values()),
                            "Guide did not list the connected host",
                        )
                        term.send(b"\r")
                        term.wait_text("4 of 4")
                        term.send(b"\r")
                        term.wait_text("Account status")
                        assert not term.label("4 of 4")
                    term.send(b"q")
                    term.finish()
                finally:
                    term.close()
                if choice == "Keep established setup":
                    assert not any(key in config.read_text() for key in ("welcomeSeen", "welcomePending"))
                    continue
                saved = config.read_text()
                assert "welcomeSeen = true" in saved and "welcomePending" not in saved
                term = Terminal(binary, home, height=24, width=80)
                try:
                    term.wait_text("73%")
                    term.pump(0.3)
                    assert not term.label("Welcome to Dojo")
                    term.send(b"q")
                    term.finish()
                finally:
                    term.close()
                assert all(call in ("status", "sessions/list") for call in calls)
            finally:
                listener.close()
    print("PASS Get started guide: logo, keyboard and mouse steps, Remote Control prompt, form return, host connect, durable close, reduced motion and small terminals")


def refresh_and_scroll(binary):
    for width, height in ((80, 24), (108, 32)):
        with tempfile.TemporaryDirectory(prefix="dojo-scroll-pty-", dir="/tmp") as root:
            home = Path(root)
            sessions = []
            for index in range(1, 18):
                tool, account = ("claude", "work") if index % 2 else ("codex", "studio")
                timestamp = f"2026-11-28T12:00:{60-index:02d}.000Z"
                sessions.append({
                    "tool": tool, "account": account,
                    "id": f"11111111-1111-4111-8111-{index:012d}", "name": f"session-{index:02d}",
                    "remoteName": None, "cwd": str(home), "branch": None, "status": "waiting",
                    "detail": "Awaiting input", "startedAt": timestamp, "updatedAt": timestamp,
                    "pid": 41 + index, "processVerified": True, "tmux": None, "link": None,
                    "linkKind": None, "remoteHost": None, "machine": "fixture",
                })
            listener, calls, _ = fixture(home, sessions)
            config = home / ".dojo/config.toml"
            config.write_text("hosts = []\n" + config.read_text().split("\n", 1)[1])
            term = Terminal(binary, home, height=height, width=width)
            def current():
                for row in term.rows.values():
                    mark = re.search(r"▌\s*(session-\d+)", row[:width//2])
                    if mark:
                        return mark.group(1)
            def selected(number):
                term.until(lambda: current() == f"session-{number:02d}", f"Expected adjacent session {number}")
            def pump(seconds):
                deadline = time.monotonic() + seconds
                observed = False
                while time.monotonic() < deadline:
                    term.pump(0.012)
                    observed |= term.busy()
                return observed

            try:
                term.wait_text("73%")
                term.send(b"2")
                selected(1)
                term.wait_text("session-02")
                pump(0.2)
                y, x = term.label("session-01", roster=True)
                term.send(f"\x1b[<65;{x + 1};{y}M\x1b[<65;{x + 1};{y}m".encode())
                selected(2)
                for index in range(3, 13):
                    term.pointer(f"session-{index - 1:02d}", 65, roster=True)
                    selected(index)
                term.pointer("Sessions", 65)
                pump(0.1)
                selected(12)
                term.pointer("session-12", 66, roster=True)
                pump(0.1)
                selected(12)
                if width >= 94:
                    term.pointer("Details", 65, last=True)
                    pump(0.1)
                    selected(12)
                term.send(b"\x1b[A")
                selected(11)
                y, x = term.label("session-11", roster=True)
                term.send(f"\x1b[<65;{x+1};{y}M".encode() * 3)
                selected(14)
                term.settle()
                # A refresh ends when its session read lands; session 13 turns blocked to mark that frame.
                # On macOS the refresh first runs two osascript desktop-app checks (80-160ms on CI), so
                # the cell may light there, but never before 160ms or after the refresh.
                sessions[12]["status"] = "blocked"
                row = term.label("session-13", roster=True)[0]
                base = dict(term.rows)
                sent_at = time.monotonic()
                early = []
                def landed():
                    early.append(term.busy() and time.monotonic() - sent_at < 0.16)
                    return "blocked" in term.rows.get(row, "")
                term.send(b"r")
                term.until(landed, "Fast refresh never finished")
                assert not any(early), "Refresh flashed the busy indicator before 160ms"
                term.until(lambda: not term.busy(), "Activity cell stayed on after refresh")
                assert not pump(0.20), "Fast refresh flashed the busy indicator"
                assert {k:v for k,v in term.rows.items() if k != row} == {k:v for k,v in base.items() if k != row}
                base = dict(term.rows)

                hold = home / "hold-status"
                hold.touch()
                sent_at = time.monotonic()
                term.send(b"r")
                term.until(lambda: (home / "pending-status").exists(), "Slow refresh never executed")
                term.until(term.busy, "Slow refresh did not use the independent activity cell")
                assert time.monotonic() - sent_at >= 0.13
                assert {k:v for k,v in term.rows.items() if k != height} == {k:v for k,v in base.items() if k != height}
                assert term.rows[height][:width-2] == base[height][:width-2]
                selected(14)
                hold.unlink()
                term.until(lambda: not term.busy(), "Activity cell stayed on after refresh")
                assert term.rows == base
                term.send(b"q")
                term.finish()
            finally:
                term.close()
                listener.close()
    print("PASS real PTY one-notch and burst scrolling across 17 mixed sessions; stable 80/108 grids and 160ms activity debounce")


def rc_projects(binary):
    with tempfile.TemporaryDirectory(prefix="dojo-projects-pty-", dir="/tmp") as root:
        home = Path(root)
        listener, _, _ = fixture(home)
        config = home / ".dojo/config.toml"
        config.write_text(
            'hosts = ["projects-peer","projects-other"]\n'
            + config.read_text().split("\n", 1)[1]
        )
        peer = json.loads((home / "ready-pilot.json").read_text())
        peer["host"] = "projects-peer"
        peer["accounts"] = [
            {
                "tool": "claude",
                "name": "main",
                "email": "work@example.invalid",
                "auth": "signed_in",
                "server": {"state": "running"},
                "rcConsent": False,
                "rcProjects": [
                    {"folder": "/srv/primary", "primary": True, "state": "running"},
                    {"folder": "/srv/extra", "primary": False, "state": "stopped"},
                ],
            }
        ]
        # One verified Claude identity on three machines, each with an independent local alias.
        other = json.loads(json.dumps(peer))
        other["host"] = "projects-other"
        other["accounts"][0]["name"] = "forest"
        other["accounts"][0]["rcProjects"] = [
            {"folder": "/srv/forest", "primary": True, "state": "running"}
        ]
        (home / "other-status.json").write_text(json.dumps(other))
        peer["accounts"].append(
            {
                "tool": "claude",
                "name": "visitor",
                "email": "work@example.invalid",
                "auth": "signed_out",
                "server": {"state": "signed_out"},
            }
        )
        peer["accounts"].append(
            {
                "tool": "codex",
                "name": "other-tool",
                "email": "work@example.invalid",
                "auth": "signed_in",
                "server": {"state": "running"},
            }
        )
        (home / "project-status.json").write_text(json.dumps(peer))
        ssh = home / ".local/bin/ssh"
        ssh.write_text(
            "#!"
            + sys.executable
            + "\n"
            + r"""
import json, os, shlex, sys
from pathlib import Path

home = Path(os.environ["HOME"])
host = sys.argv[sys.argv.index("--") + 1]
assert host in ("projects-peer","projects-other")
status_file=home/("project-status.json" if host=="projects-peer" else "other-status.json")
script = shlex.split(sys.argv[-1])[-1]
arguments = shlex.split(script.rsplit("exec ", 1)[-1])[1:]
if "rc" not in arguments:
    print(status_file.read_text())
    sys.exit(0)
operation = arguments[arguments.index("rc") + 1]
if operation == "enable":
    assert host == "projects-peer" and "--yes" in arguments
    assert arguments[arguments.index("--account") + 1] == "main"
    status = json.loads(status_file.read_text())
    status["accounts"][0]["rcConsent"] = True
    status_file.write_text(json.dumps(status))
    (home / "enabled-rc").write_text("main")
    print('{"account":"main","enabled":true}')
    sys.exit(0)
assert arguments[-2] == "--"
folder = arguments[-1]
assert arguments[arguments.index("--account") + 1] == ("main" if host=="projects-peer" else "forest")
assert "--host" not in arguments
canonical = "/srv/projects/example folder" if folder == "~/example folder" else "/srv/forest/route" if folder=="~/forest route" else folder
status = json.loads(status_file.read_text())
account = status["accounts"][0]
projects = account["rcProjects"]
primary = next(project["folder"] for project in projects if project["primary"])
if "--preview" in arguments:
    (home / "checked-project").write_text(operation + ":" + folder)
    (home / "checked-project-owner").write_text(host + "/" + arguments[arguments.index("--account") + 1])
    changed = not (operation == "set-primary" and canonical == primary)
    print(json.dumps({"folder":canonical,"primary":primary,"change":changed,"remoteControl":account.get("rcConsent",True),"expectedProjects":"a"*64}))
else:
    assert folder == canonical and "--yes" in arguments
    assert arguments[arguments.index("--expected-projects") + 1] == "a"*64
    if operation == "add":
        projects.append({"folder": folder, "primary": False, "state": "starting"})
    elif operation == "set-primary":
        account["rcProjects"] = [{"folder":folder,"primary":True,"state":"starting"}] + [
            project for project in projects if not project["primary"] and project["folder"] != folder]
    elif operation == "remove":
        account["rcProjects"] = [project for project in projects if project["folder"] != folder or project["primary"]]
    status_file.write_text(json.dumps(status))
    with (home / "changed-projects").open("a") as output:
        output.write(json.dumps([operation, folder]) + "\n")
    print("{}")
"""
        )
        ssh.chmod(0o700)
        term = Terminal(binary, home, height=30, width=108)
        try:
            term.wait_text("work")
            term.open_profile("studio@example.invalid", "fixture · local")
            assert not term.label("Remote Control projects")
            term.send(b"1")
            term.wait_text("3 hosts")
            term.select_identity("work@example.invalid")
            term.relation("projects-other", manage=True)
            term.click("Remote Control projects")
            term.wait_text("/srv/forest")
            assert not term.label("/srv/primary")
            term.click("Add project")
            term.wait_text("Project folder")
            term.send(b"~/forest route\r")
            term.wait_text("/srv/forest/route")
            assert (home / "checked-project-owner").read_text() == "projects-other/forest"
            assert not (home / "changed-projects").exists()
            term.send(b"\x1b")
            term.wait_text("/srv/forest")
            term.send(b"\x1b")
            term.wait_text("CLI sign-in")
            term.send(b"\x1b")
            term.wait_text("Signed in on")
            # Back restores the keyboard focus to this exact host/profile relationship.
            term.send(b"\r")
            term.wait_text("Claude · projects-other")
            term.send(b"\x1b")
            term.wait_text("Signed in on")
            term.relation("projects-peer")
            term.wait_text("Accounts on this host")
            term.wait_text("Claude work@example.invalid")
            term.click("Claude work@example.invalid")
            assert term.label("Accounts on this host") and not term.label("Signed in on")
            term.relation("work@example.invalid", qualifier="Claude · Default")
            term.wait_text("Signed in on")
            term.wait_text("projects-other")
            term.relation("projects-peer", manage=True)
            term.click("Remote Control projects")
            term.wait_text("/srv/primary")
            term.send(b"\x1b")
            term.wait_text("CLI sign-in")
            term.send(b"3")
            term.wait_text("SSH hosts")
            term.click("projects-peer", roster=True)
            term.wait_text("Accounts on this host")
            term.relation(
                "work@example.invalid", manage=True, qualifier="Claude · Default"
            )
            term.click("Remote Control projects")
            term.wait_text("/srv/primary")
            term.wait_text("/srv/extra")
            term.wait_text("Primary")
            mutation = home / "changed-projects"
            for commit in (False, True):
                term.click("Add project")
                term.wait_text("Project folder")
                term.send(b"~/example folder\r")
                term.wait_text("Exact folder")
                term.wait_text("/srv/projects/example folder")
                assert (home / "checked-project").read_text() == "add:~/example folder"
                assert (home / "checked-project-owner").read_text() == "projects-peer/main"
                term.wait_text("enables Remote Control")
                assert not mutation.exists()
                if not commit:
                    term.send(b"\x1b")
                    term.wait_text("/srv/primary")
            term.click("Trust and add project", last=True)
            term.wait_text("Remote Control project added.")
            term.wait_text("/srv/projects/example folder")
            assert json.loads(mutation.read_text().splitlines()[0]) == ["add", "/srv/projects/example folder"]
            term.click("Change primary")
            term.wait_text("Project folder")
            term.send(b"/srv/primary\r")
            term.wait_text("No change needed for this folder")
            assert len(mutation.read_text().splitlines()) == 1
            term.click("Change primary")
            term.wait_text("Project folder")
            term.send(b"/srv/new-primary\r")
            term.wait_text("Exact folder")
            term.wait_text("/srv/new-primary")
            term.wait_text("disconnect.")
            term.click("Trust and set primary", last=True)
            term.wait_text("Primary Remote Control project updated.")
            term.wait_text("/srv/new-primary")
            assert json.loads(mutation.read_text().splitlines()[1]) == ["set-primary", "/srv/new-primary"]

            term.click("Remove extra")
            term.wait_text("Additional project")
            term.click("Check folder")
            term.wait_text("Exact folder")
            term.wait_text("disconnect clients")
            term.click("Remove project server", last=True)
            term.wait_text("Remote Control project removed.")
            term.until(
                lambda: not term.label("/srv/extra"), "Removed project still listed"
            )
            assert json.loads(mutation.read_text().splitlines()[2]) == [
                "remove",
                "/srv/extra",
            ]
            term.send(b"\x1b")
            term.wait_text("CLI sign-in")
            term.click("Enable Remote Control")
            term.wait_text("claude.ai/code")
            # With no folder chosen, the step offers the home folder.
            row, column = term.label("Folder")
            assert term.rows[row + 1][column:].strip().startswith("~"), term.rows[row + 1]
            assert not (home / "enabled-rc").exists()
            term.click("Enable Remote Control", last=True)
            term.wait_text("Remote Control enabled.")
            assert (home / "enabled-rc").read_text() == "main"
            term.until(lambda: not term.label("Enable Remote Control"), "Consent button stayed")
            path = home / "project-status.json"
            offline = json.loads(path.read_text())
            offline["daemon"] = None
            for project in offline["accounts"][0]["rcProjects"]:
                project["state"] = "stopped"
            path.write_text(json.dumps(offline))
            term.send(b"r")
            term.wait_text("Profile unavailable")
            assert not term.label("Change primary")
            term.send(b"3")
            term.wait_text("SSH hosts")
            term.click("projects-peer", roster=True)
            term.relation("Claude work@", manage=True, qualifier="Claude · Default")
            term.click("Remote Control projects")
            term.wait_text("Daemon offline")
            term.wait_text("/srv/new-primary")
            assert not term.label("Primary · stopped")
            assert not term.label("Extra · stopped")
            term.send(b"\x1b")
            term.send(b"q")
            term.finish()
        finally:
            term.close()
            listener.close()
    print("PASS three-host account identity, bidirectional host/profile routes, scoped RC folders on two aliases, independent unsigned slots, stale route refusal, project confirmation and Remote Control consent")


if __name__ == "__main__":
    run(str(Path(sys.argv[1]).resolve(strict=True)))
