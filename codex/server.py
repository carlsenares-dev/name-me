"""name-me for Codex: an MCP server with one tool, `name_session`, that gives the chat it is called from a name.

Codex sends the chat's id with every call. The name is set through Codex's background server, the one that open
windows are connected to, so they show it at once. Whose name a chat has is read each time from the list Codex
keeps of all names, `session_index.jsonl`. Needs Python 3.9 or later and nothing else.
"""
import base64
import datetime
import glob
import json
import math
import os
import re
import socket
import sys
import time
import unicodedata

CODEX = os.environ.get('CODEX_HOME') or os.path.join(os.path.expanduser('~'), '.codex')
# Holds a file per chat with the name this plugin gave it, and the file `prefix` if the user made one.
OWN = os.path.join(CODEX, 'name-me')

LONGEST = 40
# Codex titles a chat by itself a few seconds after the first prompt. Seen: 2 to 12.
SECONDS_FOR_A_TITLE = 30
# For everything asked in one call, and for each silence.
SECONDS_FOR_ANSWERS = 8
SECONDS_OF_SILENCE = 4

TOOL = {
    'name': 'name_session',
    'title': 'Name this chat',
    'description': (
        'Gives this chat a short, fixed name. The user sees it in the status line, in the title of the terminal and in '
        'the list of `codex resume`.\n'
        'Call it yourself, without being asked and before you answer: once in the first reply in which the topic of the '
        'chat is clear, which is usually the very first one, and again whenever the user moves on to a different topic. '
        'Not for a detail or a step within the same topic, and not when you work as a subagent.\n'
        'Always read the answer, and print it when you call this from a script: it can ask for another topic or for one '
        'more step. It replaces the title Codex gave the chat. Only when it refuses because a person named the chat does '
        'that name stay.'
    ),
    'inputSchema': {
        'type': 'object',
        'properties': {
            'topic': {
                'type': 'string',
                'description': 'The topic in a word or two, for example "webshop" or "webshop checkout".',
            },
        },
        'required': ['topic'],
    },
    'annotations': {'readOnlyHint': False, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False},
}


class Refusal(Exception):
    """The chat isn't renamed. The text tells the model why, and what to change."""


def name_session(meta, topic):
    chat = meta.get('threadId')
    # The id becomes part of a path.
    if not isinstance(chat, str) or not re.fullmatch(r'[0-9a-f-]{36}', chat):
        raise Refusal("Codex didn't say which chat this is, so it can't be named.")
    turn = fields(meta, 'x-codex-turn-metadata')
    if meta.get('sessionId', chat) != chat or turn.get('thread_source') == 'subagent':
        raise Refusal('Only the main conversation can name the chat.')

    if not os.path.isabs(CODEX):  # Codex means it from another folder than this program's.
        raise Refusal(f'CODEX_HOME is "{CODEX}". Chats can only be named when the user makes it a full path.')

    server = Server.connect()
    try:
        open_chats = server.ask('thread/loaded/list')['data'] if server else []
        names, current = standing(server if chat in open_chats else None, chat)
        own = own_names(chat)
        if current and not is_free(names[chat], chat, names):
            forget(chat)
            raise Refusal(f'A person named this chat "{current}", and that name stays.')

        name = name_for(topic, prefix())
        if current == name:
            remember(chat, name)
            return f'This chat is already called {name}.'
        if any(current_name(names, other) == name for other in open_chats if other != chat):
            raise Refusal(
                f'Another open chat is already called {name}. Pick a more specific topic that says what this chat does.'
            )

        # Until the new name shows, the chat still has the one before.
        before = [old for old in own if old == current]
        remember(chat, name, *before)
        if chat not in open_chats:
            # The window has a server of its own (`codex --no-daemon`), which only Codex's own tool reaches.
            return (
                f'Now call the tool `set_thread_title` of `codex_tui` with the title "{name}" and no thread id. '
                "If you don't have that tool, the chat can't be named here: go on without a name."
            )
        try:
            server.ask('thread/name/set', {'threadId': chat, 'name': name})
        except Exception:
            remember(chat, *before)
            if current_name(names_given(), chat) != name:
                raise
        remember(chat, name)
        return f'This chat is now called {name}.'
    finally:
        if server:
            server.close()


# How a topic becomes a name. The same rules as in hooks/names.ts.

def name_for(topic, lead):
    subject = tidy(topic if isinstance(topic, str) else '')
    start = tidy(lead).rstrip('-')
    if subject == '':
        raise Refusal('The topic is empty. Give it in a word or two.')
    if re.search('[^a-z0-9-]', start) or start.startswith('-') or len(start) > LONGEST - 2:
        raise Refusal(
            f'The file {os.path.join(OWN, "prefix")} holds "{lead}", which can\'t start a name. '
            'The user has to change it to a short word of letters, digits and hyphens.'
        )
    strange = list(dict.fromkeys(re.findall('[^a-z0-9-]', subject)))
    if strange:
        signs = ', '.join(json.dumps(sign, ensure_ascii=False) for sign in strange)
        raise Refusal(f'"{topic}" can\'t be used in a name because of {signs}. Use only letters, digits and hyphens.')
    if subject.startswith('-'):
        raise Refusal(f'"{topic}" can\'t be used in a name. Start it with a letter or a digit.')

    has_prefix = start == '' or subject == start or subject.startswith(f'{start}-')
    name = subject if has_prefix else f'{start}-{subject}'
    if len(name) > LONGEST:
        raise Refusal(f'"{name}" has {len(name)} characters, and a name may have {LONGEST}. Pick a shorter topic.')
    return name


def tidy(text):
    letters = unicodedata.normalize('NFD', text.strip().lower())
    without_accents = ''.join(sign for sign in letters if not unicodedata.category(sign).startswith('M'))
    return re.sub(r'[\s_]+', '-', without_accents)


def prefix():
    return read_text(os.path.join(OWN, 'prefix')).strip()


# Whose name a chat has.

def standing(server, chat):
    """All names given, and the one the chat has now: what the list says and what Codex itself says must agree."""
    for wait in (0, 0.3):  # Codex may be saving its own title just now.
        time.sleep(wait)
        shown = server.ask('thread/read', {'threadId': chat})['thread'].get('name') or '' if server else None
        names = names_given()
        current = current_name(names, chat)
        if shown in (None, current):
            return names, current
    raise Refusal(f'This chat is called "{shown}", and it isn\'t known who named it. That name stays.')


def names_given():
    """All names of every chat, oldest first, each with its time: {chat: [(name, time)]}."""
    names = {}
    for line in read_text(os.path.join(CODEX, 'session_index.jsonl')).split('\n'):
        entry = parse(line)
        if isinstance(entry.get('id'), str) and isinstance(entry.get('thread_name'), str):
            names.setdefault(entry['id'], []).append((entry['thread_name'], seconds(entry.get('updated_at'))))
    return names


def current_name(names, chat):
    """'' for a chat without a name."""
    return names[chat][-1][0] if chat in names else ''


def is_free(given, chat, names):
    """Whether the last of the names given to a chat came from this plugin or from Codex, not from a person."""
    if is_own(given, own_names(chat)):
        return True
    if len(given) != 1:
        return False  # Codex only gives a chat its very first name.
    name, named = given[0]
    for entry in record_of(chat):
        about = fields(entry, 'payload')
        if entry.get('type') == 'session_meta':
            # Codex copied the name into a branch (`codex fork`, `/cd`): then it is whose it was in the original.
            original = str(about.get('forked_from_id'))
            branched = seconds(entry.get('timestamp'))
            until_then = [(old, since) for old, since in names.get(original, []) if since <= branched]
            if until_then and until_then[-1][0] == name:
                return is_free(until_then, original, names)
        elif entry.get('type') == 'event_msg' and about.get('type') == 'task_started':
            # Codex makes a title up just after a prompt.
            if 0 <= named - seconds(entry.get('timestamp')) <= SECONDS_FOR_A_TITLE:
                return True
    return False


def record_of(chat):
    """From Codex's record of the chat, what it says about where the chat comes from and when its turns started."""
    for path in glob.glob(os.path.join(glob.escape(CODEX), 'sessions', '*', '*', '*', f'rollout-*-{chat}.jsonl')):
        try:
            with open(path, encoding='utf-8', errors='replace') as lines:
                for line in lines:
                    if '"session_meta"' in line or '"task_started"' in line:
                        yield parse(line)
        except OSError:
            continue  # Then it isn't known who named the chat, and the name stays.


def parse(line):
    """The JSON object in a line, or an empty one: a line can be half written, or nothing we know."""
    try:
        entry = json.loads(line)
    except (ValueError, RecursionError):
        return {}
    return entry if isinstance(entry, dict) else {}


def fields(entry, name):
    """The object an entry holds under a name, or an empty one."""
    return entry[name] if isinstance(entry.get(name), dict) else {}


def seconds(moment):
    """From `2026-01-31T12:00:00.123456Z`. What can't be read is no time: every comparison with it is false."""
    try:
        whole, _, fraction = str(moment).rstrip('Z').partition('.')  # Python 3.9 can't read every number of digits.
        start = datetime.datetime.strptime(whole, '%Y-%m-%dT%H:%M:%S').replace(tzinfo=datetime.timezone.utc)
        return start.timestamp() + float(f'0.{fraction or 0}')
    except ValueError:
        return math.nan


def own_names(chat):
    """The name this plugin gave the chat. Two, the newer first, while it isn't known whether that one shows."""
    return read_text(os.path.join(OWN, chat)).split()


def is_own(given, own):
    """Whether this plugin gave the chat its name. The older of two only counts until the newer one was there."""
    before, current = ([''] + [name for name, _ in given])[-2:]
    return current in own[:1] or (current in own[1:] and before != own[0])


def remember(chat, *names):
    if not names:
        return forget(chat)
    os.makedirs(OWN, exist_ok=True)
    with open(os.path.join(OWN, chat), 'w', encoding='utf-8') as file:
        file.writelines(f'{name}\n' for name in names)


def forget(chat):
    try:
        os.remove(os.path.join(OWN, chat))
    except FileNotFoundError:
        pass


def read_text(path):
    try:
        with open(path, encoding='utf-8', errors='replace') as file:
            return file.read()
    except FileNotFoundError:
        return ''


class Server:
    """A connection to Codex's background server: JSON messages in WebSocket frames, over a socket in Codex's folder."""

    @classmethod
    def connect(cls):
        """None when no such server runs, or when this system can't reach it (Python on Windows)."""
        folder = os.path.join(CODEX, 'app-server-control')
        if not hasattr(socket, 'AF_UNIX') or not os.path.isdir(folder):
            return None
        # By its bare name, as the full path can be longer than a socket's address may be.
        os.chdir(folder)
        link = socket.socket(socket.AF_UNIX)
        link.settimeout(SECONDS_OF_SILENCE)
        try:
            link.connect('app-server-control.sock')
        except (FileNotFoundError, ConnectionRefusedError):
            link.close()
            return None
        return cls(link)

    def __init__(self, link):
        self.link = link
        self.received = b''
        self.asked = 0
        self.end = time.monotonic() + SECONDS_FOR_ANSWERS
        key = base64.b64encode(os.urandom(16)).decode()
        link.sendall((
            'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
            f'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\n\r\n'
        ).encode())
        while b'\r\n\r\n' not in self.received:
            self.wait()
        head, _, self.received = self.received.partition(b'\r\n\r\n')
        if b' 101 ' not in head.split(b'\r\n')[0]:
            raise ConnectionError("Codex's background server refused the connection")
        self.ask('initialize', {'clientInfo': {'name': 'name_me', 'title': 'name-me', 'version': '0.2.0'}})
        self.send({'method': 'initialized'})

    def ask(self, method, params=None):
        self.asked += 1
        self.send({'id': self.asked, 'method': method, 'params': params or {}})
        while True:
            message = self.receive()
            if message.get('id') != self.asked or 'method' in message:
                continue  # News about any chat, sent to everyone who is connected.
            if not isinstance(message.get('result'), dict):
                raise ConnectionError(f"Codex's background server refused it: {message.get('error')}")
            return message['result']

    def send(self, message):
        data = json.dumps(message).encode()
        size = len(data)
        head = bytes([0x81, 0x80 | size]) if size < 126 else bytes([0x81, 0x80 | 126]) + size.to_bytes(2, 'big')
        mask = os.urandom(4)
        self.link.settimeout(self.time_left())
        self.link.sendall(head + mask + bytes(byte ^ mask[i % 4] for i, byte in enumerate(data)))

    def receive(self):
        data = b''
        while True:
            first, size = self.read(2)
            if size > 125:
                size = int.from_bytes(self.read(2 if size == 126 else 8), 'big')
            part = self.read(size)
            kind = first & 0x0F
            if kind == 8:
                raise ConnectionError("Codex's background server closed the connection")
            if kind > 8:
                continue
            data += part
            if first & 0x80:
                return parse(data)

    def read(self, size):
        while len(self.received) < size:
            self.wait()
        data, self.received = self.received[:size], self.received[size:]
        return data

    def wait(self):
        self.link.settimeout(self.time_left())
        more = self.link.recv(65536)
        if not more:
            raise ConnectionError("Codex's background server closed the connection")
        self.received += more

    def time_left(self):
        left = self.end - time.monotonic()
        if left <= 0:
            raise TimeoutError("Codex's background server didn't answer in time")
        return min(left, SECONDS_OF_SILENCE)

    def close(self):
        self.link.close()


# The Model Context Protocol: one JSON message per line.

def answer(method, params):
    if method == 'initialize':
        return {
            'protocolVersion': params.get('protocolVersion', '2025-06-18'),
            'capabilities': {'tools': {}},
            'serverInfo': {'name': 'name-me', 'version': '0.2.0'},
        }
    if method == 'tools/list':
        return {'tools': [TOOL]}
    if method == 'tools/call' and params.get('name') == TOOL['name']:
        try:
            text, is_error = name_session(fields(params, '_meta'), fields(params, 'arguments').get('topic')), False
        except Refusal as refusal:
            text, is_error = str(refusal), True
        except Exception as error:  # Whatever went wrong, the chat goes on without a new name.
            text, is_error = f'The chat could not be named: {error or type(error).__name__}', True
        return {'content': [{'type': 'text', 'text': text}], 'isError': is_error}
    if method == 'ping':
        return {}
    return None


def main():
    for line in sys.stdin.buffer:
        message = parse(line)
        if 'id' not in message or 'method' not in message:
            continue
        result = answer(message['method'], fields(message, 'params'))
        outcome = {'error': {'code': -32601, 'message': 'Unknown method'}} if result is None else {'result': result}
        print(json.dumps({'jsonrpc': '2.0', 'id': message['id'], **outcome}), flush=True)


if __name__ == '__main__':
    main()
