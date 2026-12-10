"""Exercise the manager picker in a disposable Pi TUI. No model requests or real credentials."""
import fcntl, json, os, pty, select, shutil, signal, struct, subprocess, tempfile, termios, time
from pathlib import Path

root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as d:
    home = Path(d)
    marker = home / 'ready.mjs'
    marker.write_text("export default pi=>pi.on('session_start',(_,ctx)=>ctx.ui.setWidget('test',['PICKER-READY']))")
    fd, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 42, 120, 0, 0))
    cmd = [shutil.which('node'), root / 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js']
    if os.getenv('PICKER_CLI'):
        cmd = [os.environ['PICKER_CLI']]
    proc = subprocess.Popen([*cmd,'--no-session','--no-extensions','--no-skills','-e',root,'-e',marker],
        stdin=slave, stdout=slave, stderr=slave, start_new_session=True, cwd=d, env={
            'HOME':d, 'PATH':os.environ['PATH'], 'PI_CODING_AGENT_DIR':d+'/agent', 'PI_OFFLINE':'1',
            'XDG_DATA_HOME':str(Path.home()/'.local/share'), 'OPENAI_API_KEY':'offline-fixture', 'TERM':'xterm-256color'})
    os.close(slave)
    def until(text):
        buf=b''; end=time.monotonic()+8
        while text.encode() not in buf and time.monotonic()<end:
            if select.select([fd],[],[],.2)[0]: buf+=os.read(fd,65536)
        assert text.encode() in buf, (text, buf[-3500:])
    def send(text):
        os.write(fd, text.encode()); time.sleep(.15)
    try:
        until('PICKER-READY'); send('/background'); send('\r'); until('configure manager model'); send('\x1b[B'); send('\r')
        until('Only showing models'); send('gpt-4o-mini'); until('gpt-4o-mini'); send('\r'); until('Manager effort'); send('\r')
        until('Manager: openai/gpt-4o-mini'); cfg=json.loads((home/'agent/background-manager.json').read_text()); assert cfg=={'provider':'openai','model':'gpt-4o-mini','effort':'off'}, cfg
    finally:
        os.killpg(proc.pid,signal.SIGKILL); proc.wait(); os.close(fd)
