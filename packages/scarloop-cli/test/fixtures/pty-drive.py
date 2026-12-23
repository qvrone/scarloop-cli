# Drives a program in a real pseudo-terminal: python3 pty-drive.py <cwd> <home> <steps.json> -- <command...>
# steps: [["wait", seconds] | ["send", "text"]]; prints {"raw": "<terminal bytes as base64>"} on stdout.
import base64, fcntl, json, os, pty, select, struct, sys, termios, time
cwd, home, steps_path = sys.argv[1:4]
cmd = sys.argv[sys.argv.index('--') + 1:]
steps = json.load(open(steps_path))
pid, fd = pty.fork()
if pid == 0:
    env = dict(os.environ, HOME=home, TERM='xterm-256color')
    env.pop('NO_COLOR', None)
    os.chdir(cwd)
    os.execvpe(cmd[0], cmd, env)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
out = b''
# After a wait the program may be in the middle of writing (one frame of the session is more than one read, and a
# program that redraws on a timer can be writing at the very moment the time is up). With settle, reading goes on until
# nothing has arrived for QUIET seconds, for at most MORE seconds longer, so a capture ends where the program stopped
# writing and not in the middle of a line. (2026-12-20: a capture was cut in the same place nine times out of nine.)
QUIET, MORE = 0.03, 0.2
def read_for(t, settle=False):
    global out
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try: out += os.read(fd, 65536)
            except OSError: return
    stop = time.time() + MORE
    while settle and time.time() < stop:
        r, _, _ = select.select([fd], [], [], QUIET)
        if not r: return
        try: out += os.read(fd, 65536)
        except OSError: return
for kind, value in steps:
    if kind == 'wait': read_for(value, True)
    else: os.write(fd, value.encode()); read_for(0.15)
try: os.kill(pid, 9)
except OSError: pass
print(json.dumps({'raw': base64.b64encode(out).decode()}))
