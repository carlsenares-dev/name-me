"""Checks the plugin in real, hidden Claude Code sessions on macOS, Linux or Windows, without a Claude login.

A small server on this machine plays the model: it calls `name_session` with the topic a prompt names and says
"done". Claude Code itself, its records and the plugin are real. Everything is kept in a home folder of its own;
only settings that are managed for the whole machine still apply.
Usage: python tests/real-sessions.py    (Windows needs `pip install pywinpty`)"""
import glob, http.server, json, os, re, shutil, signal, subprocess, sys, tempfile, threading, time

WINDOWS = os.name == 'nt'
PLUGIN = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOL = 'mcp__name-me__name_session'
BASE = os.path.realpath(tempfile.mkdtemp(prefix='name-me-check-'))
HOME = os.path.join(BASE, 'home')
CONFIG = os.path.join(HOME, '.claude')
KEY = 'not-a-real-key-' + 'x' * 30
START = time.time()
answers, failures = [], []

def note(*words): print(f'{time.time() - START:7.2f} ', *words, flush=True)

def check(what, is_right, seen=''):
    note('PASS' if is_right else 'FAIL', what, '' if is_right else f'| seen: {seen}')
    if not is_right: failures.append(what)

# The model's part.

def text_of(content):
    if isinstance(content, str): return content
    return '\n'.join(part.get('text', '') for part in content if part.get('type') == 'text')

class Model(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *_): pass
    def handle(self):
        try: super().handle()
        except ConnectionError: pass  # A session that is stopped closes its connections.
    def reply(self, body, kind='application/json'):
        data = body.encode()
        self.send_response(200)
        for name, value in (('content-type', kind), ('content-length', str(len(data)))): self.send_header(name, value)
        self.end_headers(); self.wfile.write(data)
    def do_HEAD(self): self.reply('')
    def do_GET(self): self.reply('{}')
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers.get('content-length', 0))) or '{}')
        if not self.path.split('?')[0].endswith('/messages'): return self.reply('{"input_tokens": 10}')
        last = next((m['content'] for m in reversed(request['messages']) if m['role'] == 'user'), '')
        results = [p for p in last if isinstance(p, dict) and p.get('type') == 'tool_result'] if isinstance(last, list) else []
        has_tool = any(tool.get('name') == TOOL for tool in request.get('tools', []))
        # Claude Code may add text of its own around the prompt: only the last topic counts.
        topics = re.findall(r'topic=([a-z ]+);', text_of(last))
        block = {'type': 'text', 'text': 'done'}
        if results:
            content = results[-1].get('content')
            answers.append(content if isinstance(content, str) else text_of(content or []))
        elif topics and has_tool:
            block = {'type': 'tool_use', 'id': f'toolu_{time.time_ns()}', 'name': TOOL, 'input': {}}
        elif topics and len(request.get('tools', [])) > 3: note('the tool is not offered:', len(request['tools']), 'tools')
        if results and 'slow' in json.dumps(request['messages'][-2:]) or 'slow' in text_of(last): time.sleep(2)
        stop = 'tool_use' if block['type'] == 'tool_use' else 'end_turn'
        message = {'id': f'msg_{time.time_ns()}', 'type': 'message', 'role': 'assistant', 'model': request['model'],
                   'content': [], 'stop_reason': None, 'stop_sequence': None, 'usage': {'input_tokens': 10, 'output_tokens': 1}}
        topic = json.dumps({'topic': topics[-1]}) if topics else ''
        if not request.get('stream'):
            if stop == 'tool_use': block['input'] = json.loads(topic)
            return self.reply(json.dumps({**message, 'content': [block], 'stop_reason': stop}))
        delta = {'type': 'input_json_delta', 'partial_json': topic} if stop == 'tool_use' else {'type': 'text_delta', 'text': 'done'}
        start = block if stop == 'tool_use' else {'type': 'text', 'text': ''}
        events = [{'type': 'message_start', 'message': message},
                  {'type': 'content_block_start', 'index': 0, 'content_block': start},
                  {'type': 'content_block_delta', 'index': 0, 'delta': delta},
                  {'type': 'content_block_stop', 'index': 0},
                  {'type': 'message_delta', 'delta': {'stop_reason': stop, 'stop_sequence': None}, 'usage': {'output_tokens': 5}},
                  {'type': 'message_stop'}]
        self.reply(''.join(f'event: {e["type"]}\ndata: {json.dumps(e)}\n\n' for e in events), 'text/event-stream')

# A hidden session.

class Session:
    def __init__(self, label, *args):
        self.label, self.out, self.is_stopped = label, '', False
        cwd = os.path.join(BASE, 'work'); os.makedirs(cwd, exist_ok=True)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('CLAUDE', 'ANTHROPIC'))}
        env.update(HOME=HOME, USERPROFILE=HOME, TERM='xterm-256color', DISABLE_AUTOUPDATER='1',
                   ANTHROPIC_API_KEY=KEY, ANTHROPIC_BASE_URL=f'http://127.0.0.1:{server.server_port}')
        # On macOS the login is in the keychain, not in the home folder; with a folder of its own Claude Code looks past it.
        if sys.platform == 'darwin': env['CLAUDE_CONFIG_DIR'] = CONFIG
        settings = {'pluginConfigs': {'name-me@inline': {'options': {'prefix': 'test'}}}}
        path = os.path.join(BASE, 'settings.json'); open(path, 'w').write(json.dumps(settings))
        command = [shutil.which('claude'), '--model', 'haiku', '--plugin-dir', PLUGIN, '--settings', path, '--allowedTools', TOOL, *args]
        before = set(records())
        if WINDOWS:
            from winpty import PtyProcess
            if command[0].lower().endswith(('.cmd', '.bat')): command = ['cmd.exe', '/c', *command]
            self.process = PtyProcess.spawn(command, cwd=cwd, env=env, dimensions=(50, 160))
            self.read, self.write = lambda: self.process.read(65536), self.process.write
        else:
            import fcntl, pty, struct, termios
            pid, fd = pty.fork()
            if pid == 0: os.chdir(cwd); os.execve(command[0], command, env)
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 160, 0, 0))
            self.process, self.read = pid, lambda: os.read(fd, 65536).decode('utf8', 'replace')
            self.write = lambda text: os.write(fd, text.encode())
        threading.Thread(target=self.drain, daemon=True).start()
        self.pid = None
        self.until(lambda: self.find(before), 40)
        self.until(lambda: self.record().get('status') == 'idle', 20); time.sleep(1.5)
        note(label, 'started', args, 'record', self.pid, self.record().get('name'))
    def drain(self):
        try:
            while True: self.out += self.read()
        except (EOFError, OSError): pass
    def find(self, before):
        new = [pid for pid in records() if pid not in before]
        if new: self.pid = new[0]
        return new
    def record(self): return records().get(self.pid, {})
    def name(self): return self.record().get('name')
    def kept(self):
        """This session's files of the plugin: their endings and names."""
        found = glob.glob(os.path.join(CONFIG, 'session-names', f'{self.record().get("sessionId")}.*'))
        return {path.rsplit('.', 1)[1]: open(path).read().strip() for path in found}
    def until(self, condition, timeout):
        end = time.time() + timeout
        while time.time() < end:
            if condition(): return True
            time.sleep(0.05)
        return False
    def say(self, text):
        # Never type into a dialog: it could change something.
        if self.record().get('status') == 'waiting': raise SystemExit(f'{self.label}: a dialog is open\n{self.out[-1500:]}')
        self.write(text); time.sleep(0.8); self.write('\r')
    def ask(self, topic, more=''):
        """Asks for a name and returns what the tool answered."""
        count = len(answers)
        self.say(f'topic={topic}; {more}')
        self.until(lambda: len(answers) > count, 20)
        self.until(lambda: self.record().get('status') == 'idle', 20); time.sleep(1)
        return answers[-1] if len(answers) > count else 'NO ANSWER'
    def stop(self):
        # Once only: the process id could belong to another program by then.
        if self.is_stopped: return
        self.is_stopped = True
        try:
            if WINDOWS: subprocess.run(['taskkill', '/F', '/T', '/PID', str(self.process.pid)], capture_output=True)
            else: os.kill(self.process, signal.SIGTERM); os.waitpid(self.process, 0)
        except (OSError, ChildProcessError): pass
        with open(os.path.join(BASE, f'{self.label}.screen'), 'w', encoding='utf8') as file: file.write(self.out)

def records():
    found = {}
    for path in glob.glob(os.path.join(CONFIG, 'sessions', '*.json')):
        try: record = json.load(open(path, encoding='utf8')); found[record['pid']] = record
        except (OSError, ValueError, KeyError): pass
    return found

def main():
    first = Session('first')
    sessions = [first]
    try:
        answer = first.ask('probe alpha')
        check('a session gets its name when the reply ends', first.name() == 'test-probe-alpha', (answer, first.record(), first.kept()))
        check('the name is saved, and nothing waits', first.kept() == {'applied': 'test-probe-alpha'}, first.kept())
        first.ask('probe beta')
        check('a new topic gives a new name', first.name() == 'test-probe-beta', first.record())
        old = first.record().get('sessionId')
        first.say('/clear'); first.until(lambda: first.record().get('sessionId') != old, 10); time.sleep(1.5)
        check('/clear keeps the name, for the new id', first.record().get('sessionId') != old and first.name() == 'test-probe-beta'
              and first.kept() == {'applied': 'test-probe-beta'}, (first.record(), first.kept()))
        old = first.record().get('sessionId')
        first.say('/reload-plugins'); time.sleep(3)
        first.say('/clear'); first.until(lambda: first.record().get('sessionId') != old, 10); time.sleep(1.5)
        check('/clear keeps the name after a reload of the plugin too', first.record().get('sessionId') != old
              and first.kept() == {'applied': 'test-probe-beta'}, (first.record(), first.kept()))
        first.ask('probe gamma')
        check('after /clear the session can be renamed', first.name() == 'test-probe-gamma', first.record())

        second = Session('second'); sessions.append(second)
        answer = second.ask('probe gamma')
        check('a name another running session has is refused', 'Another running session' in answer, (answer, second.record()))
        old = second.record().get('sessionId')
        second.say('topic=probe left; slow'); time.sleep(1.5); second.say('/clear')
        second.until(lambda: second.record().get('sessionId') != old, 20); time.sleep(1)
        second.ask('probe middle')
        check('after a /clear typed during the reply the session can be renamed', second.name() == 'test-probe-middle', second.record())
        second.say('topic=probe delta; slow'); time.sleep(1.5); second.say('slow too')
        second.until(lambda: second.name() == 'test-probe-delta', 20)
        check('with a prompt waiting, the name still comes', second.name() == 'test-probe-delta', second.record())

        first.say('/rename probe mine'); first.until(lambda: first.name() == 'probe mine', 5); time.sleep(1)
        answer = first.ask('probe epsilon')
        check('a typed name stays', first.name() == 'probe mine' and 'A person named' in answer, (answer, first.record()))
        check('nothing of the plugin is left for it', first.kept() == {}, first.kept())

        given = Session('given', '--name', 'probe given'); sessions.append(given)
        answer = given.ask('probe zeta')
        check('a name given with --name stays', given.name() == 'probe given' and 'A person named' in answer, (answer, given.record()))

        session_id = second.record().get('sessionId'); second.stop(); time.sleep(1)
        resumed = Session('resumed', '--resume', session_id); sessions.append(resumed)
        answer = resumed.ask('probe eta')
        check('a resumed session can be renamed', resumed.name() == 'test-probe-eta', (answer, resumed.record(), resumed.kept()))

        left = Session('left', '--resume', old); sessions.append(left); time.sleep(1.5)
        check('the old one gets it when it is resumed', left.name() == 'test-probe-left', (left.record(), left.kept()))
    finally:
        for session in sessions: session.stop()
    note('files:', sorted(os.listdir(os.path.join(CONFIG, 'session-names'))) if os.path.isdir(os.path.join(CONFIG, 'session-names')) else 'none')
    note('FAILED: ' + '; '.join(failures) if failures else 'ALL PASSED', '| screens in', BASE)

if __name__ == '__main__':
    os.makedirs(os.path.join(CONFIG), exist_ok=True)
    work = os.path.join(BASE, 'work')
    trusted = {'hasTrustDialogAccepted': True, 'hasCompletedProjectOnboarding': True}
    # Where Claude Code looks depends on whether CLAUDE_CONFIG_DIR is set.
    for folder in (HOME, CONFIG):
        with open(os.path.join(folder, '.claude.json'), 'w') as file:
            json.dump({'hasCompletedOnboarding': True, 'theme': 'dark',
                       'customApiKeyResponses': {'approved': [KEY[-20:]], 'rejected': []},
                       'projects': {work: trusted, work.replace('\\', '/'): trusted}}, file)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Model)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    main()
    sys.exit(1 if failures else 0)
