"""Checks the plugin in real, hidden Codex windows on macOS or Linux, without a Codex login.

A small server on this machine plays the model: it calls `name_session` with the topic a prompt names, does what the
tool asks for, and says "done". Codex itself, its background server and the plugin are real. Everything is kept in a
home folder of its own; only settings that are managed for the whole machine still apply.
Usage: python tests/real-codex.py    (CODEX_BIN tests another Codex than the one on the PATH)"""
import fcntl, http.server, json, os, pty, re, shutil, struct, subprocess, sys, tempfile, termios, threading, time

PLUGIN = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CODEX = os.environ.get('CODEX_BIN') or shutil.which('codex')
BASE = os.path.realpath(tempfile.mkdtemp(prefix='name-me-codex-'))
HOME = os.path.join(BASE, '.codex')
WORK = os.path.join(BASE, 'work')
OTHER = os.path.join(WORK, 'other')
TITLE = 'Title by Codex'
START = time.time()
answers, failures, windows = [], [], []

def note(*words): print(f'{time.time() - START:7.2f} ', *words, flush=True)

def check(what, is_right, seen=''):
    note('PASS' if is_right else 'FAIL', what, '' if is_right else f'| seen: {seen}')
    if not is_right: failures.append(what)

def wait(condition, seconds=15):
    end = time.time() + seconds
    while time.time() < end:
        if condition(): return True
        time.sleep(0.05)
    return bool(condition())

# The model's part.

class Model(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *_): pass
    def handle(self):
        try: super().handle()
        except ConnectionError: pass  # A window that is stopped closes its connections.
    def reply(self, body, kind='application/json'):
        data = body.encode()
        self.send_response(200)
        for name, value in (('content-type', kind), ('content-length', str(len(data)))): self.send_header(name, value)
        self.end_headers(); self.wfile.write(data)
    def do_GET(self): self.reply('{"models": [], "data": []}')
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers.get('content-length', 0))) or '{}')
        items = request.get('input') or []
        last = items[-1] if items else {}
        prompt = json.dumps(next((item for item in reversed(items) if item.get('role') == 'user'), ''))
        topics = re.findall(r'topic=([a-z ]+);', prompt)
        say = {'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': 'done'}]}
        if (request.get('text') or {}).get('format'):  # Codex asks for a title of the chat.
            if 'late title' in prompt: time.sleep(3)
            say['content'][0]['text'] = json.dumps({'title': TITLE})
        elif last.get('type') == 'function_call_output':
            text = json.dumps(last.get('output'))
            answers.append(text)
            title = re.search(r'with the title \\+"([a-z-]+)', text)
            if title: say = self.call(request, 'set_thread_title', {'title': title[1]}) or say
        elif 'use an agent' in prompt:
            say = self.call(request, 'spawn_agent', {'message': 'topic=helper; help with this'}) or say
        elif topics:
            if 'late call' in prompt: time.sleep(2)
            say = self.call(request, 'name_session', {'topic': topics[-1]}) or say
        events = [
            {'type': 'response.created', 'response': {'id': 'r'}},
            {'type': 'response.output_item.done', 'item': say},
            {'type': 'response.completed', 'response': {'id': 'r', 'usage': {'input_tokens': 0, 'output_tokens': 0, 'total_tokens': 0}}},
        ]
        self.reply(''.join(f'event: {e["type"]}\ndata: {json.dumps(e)}\n\n' for e in events), 'text/event-stream')
    def call(self, request, tool, arguments):
        for space in request.get('tools', []):
            if any(one.get('name') == tool for one in space.get('tools', [])):
                return {'type': 'function_call', 'call_id': f'c{time.time_ns()}', 'namespace': space['name'], 'name': tool, 'arguments': json.dumps(arguments)}
        note('the tool is not offered:', tool)

# Codex's part.

environment = {k: v for k, v in os.environ.items() if not k.startswith(('CODEX', 'OPENAI', 'CLAUDE'))}
environment.update(HOME=BASE, CODEX_HOME=HOME, TERM='xterm-256color')

def codex(*arguments):
    run = subprocess.run([CODEX, *arguments], env=environment, cwd=WORK, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
    if run.returncode: note('codex', *arguments, '->', run.stdout, run.stderr)
    return run

class Window:
    def __init__(self, *arguments):
        self.output = b''
        self.known = set(index())
        self.pid, self.end = pty.fork()
        if self.pid == 0:
            os.chdir(WORK)
            os.execve(CODEX, [CODEX, *arguments], environment)
        fcntl.ioctl(self.end, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 140, 0, 0))
        threading.Thread(target=self.read, daemon=True).start()
        windows.append(self)
        wait(lambda: b'Ask Codex' in self.output or b'for shortcuts' in self.output, 25)
        time.sleep(1)
    def read(self):
        while True:
            try: data = os.read(self.end, 65536)
            except OSError: return
            if not data: return
            self.output += data
            # What Codex asks a terminal when it starts.
            if b'\x1b[6n' in data: os.write(self.end, b'\x1b[1;1R')
            if b'\x1b[c' in data: os.write(self.end, b'\x1b[?62;c')
    def type(self, text):
        os.write(self.end, text.encode()); time.sleep(0.4); os.write(self.end, b'\r')
    def prompt(self, text):
        """Sends a prompt and waits for the tool's answer."""
        before = len(answers)
        self.type(text)
        if not wait(lambda: len(answers) > before, 8):
            os.write(self.end, b'\r')  # Codex ignores the key while it is still starting.
            wait(lambda: len(answers) > before)
        return answers[-1] if len(answers) > before else 'no answer'
    def title(self):
        titles = re.findall(rb'\x1b\][02];([^\x07\x1b]*)', self.output)
        return titles[-1].decode(errors='replace') if titles else ''
    def shows(self, name): return wait(lambda: re.search(rf'(^|\s){re.escape(name)} \|', self.title()), 5)
    def chat(self):
        """The id of the chat that got its first name in this window."""
        return next((chat for chat in index() if chat not in self.known), None)
    def close(self):
        if self not in windows: return
        windows.remove(self)
        with open(os.path.join(BASE, f'{self.pid}.screen'), 'wb') as file: file.write(self.output)
        for signal in (15, 9):
            try: os.kill(self.pid, signal)
            except ProcessLookupError: break
            if wait(lambda: os.waitpid(self.pid, os.WNOHANG)[0], 3): break

def index():
    """All names Codex has noted, by chat."""
    names = {}
    path = os.path.join(HOME, 'session_index.jsonl')
    for line in open(path) if os.path.exists(path) else []:
        entry = json.loads(line)
        names.setdefault(entry['id'], []).append(entry['thread_name'])
    return names

def stop_updater():
    """The background server's updater, a process of its own, goes on after `daemon stop`."""
    try:
        with open(os.path.join(HOME, 'app-server-daemon', 'daemon-updater.pid')) as file: os.kill(json.load(file)['pid'], 15)
    except (OSError, ValueError, KeyError, TypeError): pass

def main():
    model = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Model)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    os.makedirs(HOME); os.makedirs(OTHER)
    with open(os.path.join(HOME, 'config.toml'), 'w') as file:
        file.write(f'''model = "stand-in"
model_provider = "stand-in"
check_for_update_on_startup = false
[model_providers.stand-in]
name = "stand-in"
base_url = "http://127.0.0.1:{model.server_port}/v1"
wire_api = "responses"
[projects."{WORK}"]
trust_level = "trusted"
[features]
daemon_updates = false
''')
    note(codex('--version').stdout.strip())
    codex('plugin', 'marketplace', 'add', PLUGIN)
    check('the plugin installs', codex('plugin', 'add', 'name-me@name-me').returncode == 0)

    run = codex('exec', '--skip-git-repo-check', 'topic=nothing; just once')
    check('codex exec goes on without a name', run.returncode == 0 and 'done' in run.stdout and not index(), (run.stdout, run.stderr))
    check('Codex has nothing to say against the plugin', 'failed to parse' not in run.stderr, run.stderr)

    first = Window()
    said = first.prompt('late call topic=web shop; fix the checkout')
    check('the first name shows at once', first.shows('web-shop'), (said, first.title()))
    names = index().get(first.chat(), [])
    check("it replaces Codex's own title", names == [TITLE, 'web-shop'], names)
    said = first.prompt('topic=newsletter; now something else')
    check('a new topic changes the name', first.shows('newsletter'), (said, first.title()))

    before = len(answers)
    first.type('use an agent for this')
    wait(lambda: len(answers) > before + 1)
    said = answers[before:]
    check('a subagent can not name the chat', any('Only the main conversation' in one for one in said) and first.shows('newsletter'), (said, first.title()))

    second = Window()
    said = second.prompt('topic=newsletter; the same in another window')
    check('the name of another open chat is refused', 'already called newsletter' in said, said)
    second.close()

    third = Window()
    said = third.prompt('late title topic=invoices; name before title')
    time.sleep(4)
    names = index().get(third.chat(), [])
    check("Codex's title doesn't replace the name when it comes later", names == ['invoices'] and third.shows('invoices'), (said, names, third.title()))
    original = third.chat()
    third.close()

    branch = Window('fork', original)
    said = branch.prompt('topic=winter; in a branch of that chat')
    check('a branch of the chat gets a name of its own', branch.shows('winter') and index()[original][-1] == 'invoices', (said, branch.title(), index()))
    branch.close()

    chat = first.chat()
    first.type('/rename spring sale'); time.sleep(1)
    if not first.shows('spring sale'): os.write(first.end, b'\r')
    check('a person can rename the chat', first.shows('spring sale'), first.title())
    said = first.prompt('topic=summer; and now this')
    check("a person's name stays", 'A person named this chat' in said and first.shows('spring sale'), (said, first.title()))
    first.close()

    again = Window('resume', chat)
    said = again.prompt('topic=summer; after coming back')
    check('it still stays when the chat is resumed', 'A person named this chat' in said and again.shows('spring sale'), (said, again.title()))
    again.type(f'/cd {OTHER}')
    check('another folder makes it another chat', wait(lambda: again.chat() not in (None, chat), 5), (again.chat(), again.title()))
    said = again.prompt('topic=summer; in another folder')
    check("and a person's name still stays", 'A person named this chat' in said and again.shows('spring sale'), (said, again.title()))
    again.close()

    alone = Window('--no-daemon')
    said = alone.prompt('topic=recipes; without the background server')
    check('without the background server the name shows as well', alone.shows('recipes'), (said, alone.title()))
    said = alone.prompt('topic=garden; and another topic')
    check('and changes with the topic', alone.shows('garden'), (said, alone.title()))
    alone.close()

try:
    main()
except Exception as error:
    check('the checks run to the end', False, repr(error))
finally:
    for window in list(windows): window.close()
    codex('app-server', 'daemon', 'stop')
    stop_updater()
    note(f'{len(failures)} failed' if failures else 'all passed')
    if failures: note('kept for a look:', BASE)
    else: shutil.rmtree(BASE, ignore_errors=True)
sys.exit(bool(failures))
