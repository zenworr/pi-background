"""Disposable TUI cold-start sanity check and empty-editor key-to-paint timings. No models."""
import tempfile, os, struct, termios, fcntl, pty, time, subprocess, signal, json, select, statistics
from pathlib import Path
root=Path(__file__).resolve().parents[1]
cli=root/'node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
with tempfile.TemporaryDirectory() as d:
    home=Path(d); marker=home/'marker.mjs'; marker.write_text("export default pi=>pi.on('session_start',(_,ctx)=>ctx.ui.setWidget('bench',['BENCH-FRAME-READY']))")
    env=dict(PATH=os.environ['PATH'],HOME=d,PI_CODING_AGENT_DIR=str(home/'.pi/agent'),PI_OFFLINE='1',TERM='xterm-256color',LANG='C.UTF-8')
    def run(paths,width):
        fd,slave=pty.openpty();fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',42,width,0,0)); start=time.monotonic()
        p=subprocess.Popen(['node',cli,'--no-session','--no-extensions','--no-skills','--no-themes','--no-prompt-templates',*[arg for path in [*paths,marker] for arg in ['-e',path]]],stdin=slave,stdout=slave,stderr=slave,env=env,cwd=d,start_new_session=True);os.close(slave)
        def until(marker):
            end=time.monotonic()+10; buf=b''
            while marker not in buf:
                if time.monotonic()>end:raise RuntimeError('missing PTY evidence: '+repr(marker))
                if select.select([fd],[],[],.2)[0]:buf+=os.read(fd,65536)
        try:
            until(b'BENCH-FRAME-READY');first=(time.monotonic()-start)*1000;lat=[]
            for char in 'xyzjklqr':
                t=time.monotonic();os.write(fd,char.encode());until(char.encode());lat.append((time.monotonic()-t)*1000)
            return [first,lat]
        finally:os.killpg(p.pid,signal.SIGKILL);p.wait();os.close(fd)
    opts={'baseline':[], 'candidate':[root]}
    for i in range(int(os.getenv('BACKGROUND_PTY_PAIRS','3'))):
        for k in (list(opts) if i%2==0 else list(reversed(opts))):
            startup,lat=run(opts[k],43 if i%2==0 else 120);print(json.dumps(dict(k=k,ms=startup,keys=lat)),flush=True)
