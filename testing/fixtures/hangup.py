# Runs a command in its own controlling terminal. Once the given text appears, it does what an SSH
# server may do when its client goes away: kill the session's own process and close the terminal.
import fcntl
import os
import select
import signal
import subprocess
import sys
import termios
import time

text, argv = sys.argv[1].encode(), sys.argv[2:]
master, slave = os.openpty()
child = subprocess.Popen(
    argv,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    start_new_session=True,
    preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0),
)
os.close(slave)
output, deadline = b"", time.monotonic() + 20
while text not in output:
    assert time.monotonic() < deadline, output.decode(errors="replace")
    if select.select([master], [], [], 0.1)[0]:
        output += os.read(master, 65536)
os.kill(child.pid, signal.SIGKILL)
child.wait()
os.close(master)
sys.stdout.write(output.decode(errors="replace"))
