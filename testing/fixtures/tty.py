# Runs a command in a terminal, prints what it showed and exits with its status. Each [y/N]
# question gets the next answer from DOJO_TTY_ANSWERS (comma separated), or "n".
import os
import select
import subprocess
import sys
import time

answers = [a for a in os.environ.get("DOJO_TTY_ANSWERS", "").split(",") if a]
master, slave = os.openpty()
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
output, asked, done_at = b"", 0, None
while True:
    ready, _, _ = select.select([master], [], [], 0.1)
    if ready:
        try:
            data = os.read(master, 65536)
        except OSError:
            data = b""
        if not data:
            break
        output += data
        while output.count(b"[y/N]") > asked:
            os.write(master, (answers[asked] if asked < len(answers) else "n").encode() + b"\r")
            asked += 1
    elif child.poll() is not None:
        # Another process may still hold the terminal open. Stop once output settles.
        done_at = done_at or time.monotonic()
        if time.monotonic() - done_at > 0.5:
            break
sys.stdout.write(output.decode(errors="replace").replace("\r\n", "\n"))
sys.exit(child.wait())
