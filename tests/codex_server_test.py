"""Tests of the Codex server from outside: they start it, talk to it, and look at what it does.

    python3 tests/codex_server_test.py

They were written from the rules, not from the code. A small fake takes the place of Codex's background server.
"""

import base64
import concurrent.futures
import contextlib
import datetime
import hashlib
import json
import os
import queue
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

SERVER = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "codex", "server.py")
ME = "01a2a2c5-a687-7480-90ca-c5a5eacfe25a"
OTHER = "01a2a2c6-1111-7222-8333-c5a5eacfe25b"
THIRD = "01a2a2c7-1111-7222-8333-c5a5eacfe25c"
LIMIT = 14  # "about 12 seconds"
UTC = datetime.timezone.utc
IS_ROOT = os.geteuid() == 0

SET = "thread/name/set"
LIST = "thread/loaded/list"
READ = "thread/read"


def now():
    return datetime.datetime.now(UTC)


def stamp(moment, digits=6):
    text = moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S")
    if digits:
        text += "." + (moment.strftime("%f") + "000")[:digits]
    return text + "Z"


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def later(moment, seconds):
    return moment + datetime.timedelta(seconds=seconds)


class Gone(Exception):
    """The other side closed the connection."""


class Fake:
    """Codex's background server. `fault` is (stage, kind); the stages are "upgrade" and the methods."""

    def __init__(self, world):
        self.world = world
        self.open = [ME]
        self.fault = None
        self.noise = False
        self.bytewise = False
        self.fragments = False
        self.before = {}  # method -> what happens just before the answer is made
        self.after_set = None  # what happens after a name is set and before the answer
        self.before_fault = None
        self.shown = None  # the name it says the chat has, when that isn't the one in the list
        self.messages = []
        self.problems = []
        self.stopping = threading.Event()
        self.path = os.path.join(world.home, "app-server-control", "app-server-control.sock")
        self.listener = bind(self.path)
        self.listener.listen(16)
        threading.Thread(target=self.accept, daemon=True).start()

    def sets(self):
        return [message.get("params") for message in list(self.messages) if message.get("method") == SET]

    def stop(self, keep_file=False):
        self.stopping.set()
        with contextlib.suppress(OSError):
            self.listener.shutdown(socket.SHUT_RDWR)
        self.listener.close()
        if not keep_file:
            with contextlib.suppress(OSError):
                os.unlink(self.path)

    def accept(self):
        while not self.stopping.is_set():
            try:
                connection, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self.serve, args=(connection,), daemon=True).start()

    def serve(self, connection):
        try:
            connection.settimeout(40)
            self.talk(connection)
        except (Gone, OSError):
            pass
        except Exception as error:  # a fault of the fake must not look like one of the program
            self.problems.append("the fake failed: %r" % error)
        finally:
            connection.close()

    # Bytes and frames.

    def read(self, connection, count):
        data = b""
        while len(data) < count:
            piece = connection.recv(count - len(data))
            if not piece:
                raise Gone
            data += piece
        return data

    def write(self, connection, data):
        if self.bytewise:
            for index in range(len(data)):
                connection.sendall(data[index:index + 1])
        else:
            connection.sendall(data)

    @staticmethod
    def frame(data, opcode=1, final=True):
        first = bytes([(128 if final else 0) | opcode])
        if len(data) < 126:
            return first + bytes([len(data)]) + data
        if len(data) < 65536:
            return first + b"\x7e" + struct.pack(">H", len(data)) + data
        return first + b"\x7f" + struct.pack(">Q", len(data)) + data

    def text(self, message):
        data = compact(message).encode(errors="replace")
        if self.fragments:
            third = max(1, len(data) // 3)
            return (self.frame(data[:third], 1, False) + self.frame(b"still there?", 9)
                    + self.frame(data[third:2 * third], 0, False) + self.frame(data[2 * third:], 0))
        return self.frame(data)

    def chatter(self):
        return (self.text({"method": "thread/name/updated", "params": {"threadId": OTHER, "threadName": "Größe 🛒"}})
                + self.frame(b"ping", 9)
                + self.text({"method": "thread/status/changed", "params": {"threadId": ME, "status": {"type": "idle"}}}))

    # The conversation.

    def talk(self, connection):
        head = b""
        while b"\r\n\r\n" not in head:
            head += self.read(connection, 1)
        if self.fault and self.fault[0] == "upgrade":
            return self.fail(connection, "upgrade", None)
        lines = head.decode("latin-1").split("\r\n")
        fields = {}
        for line in lines[1:]:
            key, _, value = line.partition(":")
            fields[key.strip().lower()] = value.strip()
        key = fields.get("sec-websocket-key", "")
        if not (lines[0].startswith("GET ") and lines[0].endswith(" HTTP/1.1") and fields.get("host")
                and fields.get("upgrade", "").lower() == "websocket" and "upgrade" in fields.get("connection", "").lower()
                and fields.get("sec-websocket-version") == "13" and len(base64.b64decode(key or "")) == 16):
            self.problems.append("not a proper upgrade request: %r" % head)
            self.write(connection, b"HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n")
            return None
        accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        reply = (b"HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n"
                 b"sec-websocket-accept: " + accept + b"\r\n\r\n")
        self.write(connection, reply + (self.chatter() if self.noise else b""))
        state = {"asked": False, "ready": False}
        whole = b""
        while True:
            first, second = self.read(connection, 2)
            size = second & 127
            if size == 126:
                size = struct.unpack(">H", self.read(connection, 2))[0]
            elif size == 127:
                size = struct.unpack(">Q", self.read(connection, 8))[0]
            if not second & 128:
                self.problems.append("a frame from the client is not masked")
                return None
            mask = self.read(connection, 4)
            data = bytes(byte ^ mask[index % 4] for index, byte in enumerate(self.read(connection, size)))
            opcode = first & 15
            if opcode == 8:
                self.write(connection, self.frame(data, 8))
                return None
            if opcode == 9:
                self.write(connection, self.frame(data, 10))
            if opcode not in (0, 1):
                continue
            whole += data
            if first & 128:
                message, whole = json.loads(whole.decode()), b""
                if self.handle(connection, message, state) == "end":
                    return None

    def handle(self, connection, message, state):
        self.messages.append(message)
        if "jsonrpc" in message:
            self.problems.append("a message has a jsonrpc field")
        method, number = message.get("method"), message.get("id")
        if method == "initialized":
            state["ready"] = state["asked"]
            return None
        if number is None:
            return None
        if self.fault and self.fault[0] == method:
            if self.before_fault:
                self.before_fault()
            self.fail(connection, method, message)
            return "end"
        if method in self.before:
            self.before[method]()
        if self.noise:
            self.write(connection, self.chatter())
        answer = {"id": number}
        params = message.get("params") or {}
        if method == "initialize":
            state["asked"] = True
            answer["result"] = {"userAgent": "fake/1.0", "codexHome": self.world.home}
        elif not state["ready"]:
            self.problems.append("%s came before the initialized message" % method)
            answer["error"] = {"code": -32600, "message": "Not initialized"}
        elif method == LIST:
            answer["result"] = {"data": list(self.open)}
        elif method == READ and params.get("threadId") in self.open:
            name = self.world.name(params["threadId"]) if self.shown is None else self.shown
            answer["result"] = {"thread": {"id": params["threadId"], "name": name or None}}
        elif method == SET and params.get("threadId") in self.open:
            self.world.note(params["name"], params["threadId"])
            if self.after_set:
                self.after_set()
            answer["result"] = {}
        else:
            answer["error"] = {"code": -32600, "message": "thread not found"}
        self.write(connection, self.text(answer))
        if self.noise:
            self.write(connection, self.chatter())
        return None

    def fail(self, connection, stage, message):
        kind = self.fault[1]
        number = message and message.get("id")
        if kind.startswith("applied"):
            self.world.note(message["params"]["name"], message["params"]["threadId"])
        if kind in ("close", "applied, close"):
            return
        if kind == "error":
            if stage == "upgrade":
                connection.sendall(b"HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n")
            else:
                connection.sendall(self.text({"id": number, "error": {"code": -32600, "message": "out of order"}}))
        elif kind == "not json":
            connection.sendall(b"HELLO\r\n\r\n" if stage == "upgrade" else self.frame(b"{ not json"))
        elif kind == "odd json":
            for value in (None, 7, [], "x", {}, {"id": None}, {"id": [number], "result": 3}):
                connection.sendall(self.frame(compact(value).encode()))
        elif kind == "not utf-8":
            connection.sendall(b"\xff\xfe\r\n\r\n" if stage == "upgrade" else self.frame(b'{"id":"\xff\xfe"}'))
        elif kind == "raw bytes":
            connection.sendall(b"\xff\x00\x13garbage\x00" * 50)
        elif kind == "endless frame":
            connection.sendall(b"\x81\x7f" + struct.pack(">Q", 1 << 62) + b"xxxx")
        elif kind.startswith("answer "):
            connection.sendall(self.frame(('{"id":%s,%s}' % (json.dumps(number), kind[7:])).encode()))
        elif kind == "chatter":
            line = b"x-more: headers\r\n" if stage == "upgrade" else self.chatter()
            if stage == "upgrade":
                connection.sendall(b"HTTP/1.1 101 Switching Protocols\r\n")
            while not self.stopping.wait(0.3):
                connection.sendall(line)
        # Then nothing more comes, but the connection stays open until the program or the test ends it.
        while not self.stopping.is_set() and connection.recv(4096):
            pass


WORKING_FOLDER = threading.Lock()


def bind(path):
    """A Unix socket at any path. One that is too long for bind is reached by changing into its folder."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    if len(path.encode()) < 100:
        listener.bind(path)
        return listener
    with WORKING_FOLDER:
        before = os.getcwd()
        os.chdir(os.path.dirname(path))
        try:
            listener.bind(os.path.basename(path))
        finally:
            os.chdir(before)
    return listener


class World:
    """A CODEX_HOME of its own, the program running in it and, when asked for, the fake server."""

    def __init__(self, fake=True, home="codex", env=None):
        self.root = tempfile.mkdtemp(prefix="nm-", dir="/tmp")
        self.home = os.path.join(self.root, home)
        os.makedirs(self.home)
        self.index = os.path.join(self.home, "session_index.jsonl")
        self.kept = os.path.join(self.home, "name-me")
        self.env = env or {}
        self.start = later(now(), -3600)  # when the chat's first turn started
        self.process = None
        self.number = 100
        self.lock = threading.Lock()
        self.fake = Fake(self) if fake else None

    def close(self):
        self.end_program()
        if self.fake:
            self.fake.stop()
        for folder, _, _ in os.walk(self.root):
            with contextlib.suppress(OSError):
                os.chmod(folder, 0o700)
        shutil.rmtree(self.root, ignore_errors=True)

    # Codex's files.

    def append(self, data):
        with self.lock, open(self.index, "ab") as file:
            file.write(data)

    def note(self, name, thread=ME, at=None, digits=6):
        line = {"id": thread, "thread_name": name, "updated_at": stamp(at or now(), digits)}
        self.append(compact(line).encode() + b"\n")

    def lines(self):
        try:
            with open(self.index, "rb") as file:
                return file.read()
        except OSError:
            return b""

    def name(self, thread=ME):
        current = ""
        for line in self.lines().split(b"\n"):
            with contextlib.suppress(ValueError, TypeError, KeyError, RecursionError):
                entry = json.loads(line)
                if entry["id"] == thread:
                    current = entry["thread_name"]
        return current

    def turn(self, at, digits=3):
        return compact({"timestamp": stamp(at, digits), "type": "event_msg",
                        "payload": {"type": "task_started", "turn_id": "t1", "model_context_window": 258400}}).encode()

    def record(self, lines, thread=ME, day="2026/12/23"):
        folder = os.path.join(self.home, "sessions", *day.split("/"))
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, "rollout-%sT12-57-31-%s.jsonl" % (day.replace("/", "-"), thread))
        with open(path, "wb") as file:
            file.write(b"\n".join(lines) + b"\n")
        return path

    def title(self, name="Fix the checkout", after=2.0):
        """A title that Codex made up."""
        self.record([self.turn(self.start)])
        self.note(name, at=later(self.start, after))

    def prefix(self, data):
        os.makedirs(self.kept, exist_ok=True)
        with open(os.path.join(self.kept, "prefix"), "wb") as file:
            file.write(data)

    def tree(self):
        found = {}
        for folder, folders, files in os.walk(self.root):
            if folder == self.root and "Library" in folders:
                folders.remove("Library")  # the Python of macOS itself keeps a cache there
            for name in folders:
                found[os.path.join(folder, name)] = None
            for name in files:
                path = os.path.join(folder, name)
                if os.path.isfile(path) and not path.endswith("/stderr"):
                    with open(path, "rb") as file:
                        found[path] = file.read()
        return found

    # The program.

    def begin_program(self):
        env = dict(os.environ, HOME=self.root, CODEX_HOME=self.home)
        env.update(self.env)
        with open(os.path.join(self.root, "stderr"), "ab") as errors:
            self.process = subprocess.Popen([sys.executable, "-u", SERVER], stdin=subprocess.PIPE,
                                            stdout=subprocess.PIPE, stderr=errors, env=env, cwd=self.root)
        self.answers = queue.Queue()
        threading.Thread(target=self.listen, args=(self.process, self.answers), daemon=True).start()

    @staticmethod
    def listen(process, answers):
        for line in process.stdout:
            answers.put(line)
        answers.put(None)

    def end_program(self):
        if not self.process:
            return
        process, self.process = self.process, None
        with contextlib.suppress(OSError):
            process.stdin.close()
        try:
            process.wait(0.5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()

    def send(self, data):
        if not self.process:
            self.begin_program()
        with contextlib.suppress(BrokenPipeError):
            self.process.stdin.write(data + b"\n")
            self.process.stdin.flush()

    def receive(self, timeout=LIMIT):
        try:
            line = self.answers.get(timeout=timeout)
        except queue.Empty:
            raise AssertionError("no answer within %s seconds" % timeout) from None
        if line is None:
            self.answers.put(None)  # it stays ended for the next one who asks
            with open(os.path.join(self.root, "stderr"), errors="replace") as file:
                raise AssertionError("the program ended: " + file.read()[-600:])
        return json.loads(line.decode("utf-8"))

    def request(self, method, params=None, number=None):
        if number is None:
            self.number += 1
            number = self.number
        message = {"jsonrpc": "2.0", "id": number, "method": method}
        if params is not None:
            message["params"] = params
        self.send(json.dumps(message).encode())
        answer = self.receive()
        if answer.get("id") != number or answer.get("jsonrpc") != "2.0":
            raise AssertionError("not the answer to request %r: %r" % (number, answer))
        return answer

    def call(self, topic, thread=ME, meta=None):
        if meta is None:
            meta = {"threadId": thread, "sessionId": thread, "x-codex-turn-metadata": {"thread_source": "user"}}
        answer = self.request("tools/call", {"name": "name_session", "arguments": {"topic": topic}, "_meta": meta})
        if "result" not in answer:
            raise AssertionError("a tool call got no result: %r" % answer)
        result = answer["result"]
        text = result["content"][0]["text"]
        if result["content"][0]["type"] != "text" or not text.strip() or not isinstance(result.get("isError"), bool):
            raise AssertionError("not a proper result: %r" % result)
        return result["isError"], text


def holds(text, name):
    """The text has exactly this name, not only a longer one that contains it."""
    return re.search(r"(?<![a-z0-9-])%s(?![a-z0-9-])" % re.escape(name), text) is not None


class Case(unittest.TestCase):
    def world(self, **options):
        world = World(**options)
        self.addCleanup(world.close)
        return world

    def check_fake(self, world):
        if world.fake:
            self.assertEqual(world.fake.problems, [])

    def named(self, world, topic, name=None, thread=ME):
        """The call names the chat, on the background server."""
        name = name or topic
        before = len(world.fake.sets())
        failed, text = world.call(topic, thread)
        self.check_fake(world)
        self.assertFalse(failed, "refused %r: %s" % (topic, text))
        self.assertEqual(world.fake.sets()[before:], [{"threadId": thread, "name": name}], text)
        self.assertEqual(world.name(thread), name)
        self.assertTrue(holds(text, name), text)
        return text

    def refused(self, world, topic, *parts, **options):
        """The call is refused and nothing changes."""
        lines, sets = world.lines(), len(world.fake.sets()) if world.fake else 0
        failed, text = world.call(topic, **options)
        self.assertEqual(world.lines(), lines, "the name was changed: " + text)
        self.assertEqual(len(world.fake.sets()) if world.fake else 0, sets, "a name was sent: " + text)
        self.assertTrue(failed, "not refused: " + text)
        self.assertNotIn("set_thread_title", text)
        for part in parts:
            self.assertIn(part, text)
        return text

    def asked(self, world, topic, name=None):
        """The program sets nothing and asks the model to do it."""
        name = name or topic
        lines, sets = world.lines(), len(world.fake.sets()) if world.fake else 0
        _, text = world.call(topic)
        self.assertEqual(world.lines(), lines)
        self.assertEqual(len(world.fake.sets()) if world.fake else 0, sets)
        self.assertIn("set_thread_title", text)
        self.assertIn("codex_tui", text)
        self.assertTrue(holds(text, name), text)
        return text


class TheName(Case):  # rule 1
    def test_topics_that_become_names(self):
        for topic, name in [
            ("webshop", "webshop"), ("Web Shop", "web-shop"), ("web_shop", "web-shop"), ("  web shop \n", "web-shop"),
            ("web\tshop two", "web-shop-two"), ("web\u00a0shop", "web-shop"), ("Café Übersicht", "cafe-ubersicht"),
            ("Cafe\u0301 list", "cafe-list"), ("İzmir", "izmir"), ("2nd try", "2nd-try"), ("x" * 40, "x" * 40),
        ]:
            with self.subTest(topic=topic):
                self.named(self.world(), topic, name)

    def test_topics_that_are_refused(self):
        world = self.world()
        self.named(world, "first")
        for topic, part in [
            ("", ""), ("   ", ""), (None, ""), (7, ""), (["webshop"], ""), ({"a": 1}, ""), ("web/shop", "/"), ("a.b.c", "."),
            ("Straße", "ß"), ("shop 🛒", ""), ("../../x", "."), ("-shop", ""), ("_shop", ""), ("shop ٣", ""), ("магазин", ""),
            ("web\x00shop", ""), ("x" * 41, "40"), ("x" * 200000, "40"),
        ]:
            with self.subTest(topic=str(topic)[:50]):
                self.refused(world, topic, part)
        self.named(world, "second")

    def test_half_a_character_in_the_topic(self):
        world = self.world()
        self.refused(world, "shop \ud83d")
        self.named(world, "webshop")

    def test_prefix(self):
        for prefix, topic, name in [
            (b"mac", "webshop", "mac-webshop"), (b"mac\n", "webshop", "mac-webshop"), (b"mac", "mac webshop", "mac-webshop"),
            (b"mac", "mac-webshop", "mac-webshop"), (b"mac", "machine", "mac-machine"), (b"mac", "Mac_Webshop", "mac-webshop"),
            (b"", "webshop", "webshop"), (b"\n", "webshop", "webshop"), (b"mac", "x" * 36, "mac-" + "x" * 36),
        ]:
            with self.subTest(prefix=prefix, topic=topic):
                world = self.world()
                world.prefix(prefix)
                self.named(world, topic, name)

    def test_refusals_with_a_prefix(self):
        world = self.world()
        world.prefix(b"mac\n")
        self.refused(world, "x" * 37, "40")
        self.refused(world, "")
        self.refused(world, "web/shop", "/")

    def test_prefix_that_can_not_be_in_a_name(self):
        for prefix in (b"my/mac", b"../x", b"m\xff\xfec", "büro🛒".encode(), b"x" * 45):
            with self.subTest(prefix=prefix):
                world = self.world()
                world.prefix(prefix)
                self.assertIn("prefix", self.refused(world, "webshop").lower())
                world.prefix(b"mac")
                self.named(world, "webshop", "mac-webshop")

    def test_the_prefix_is_not_overwritten(self):
        world = self.world()
        world.prefix(b"mac\n")
        self.named(world, "webshop", "mac-webshop")
        with open(os.path.join(world.kept, "prefix"), "rb") as file:
            self.assertEqual(file.read(), b"mac\n")


class WhoseNameItIs(Case):  # rules 2 and 3
    def persons(self, world, name=None):
        """The name counts as a person's, on every later call and after a restart."""
        name = world.name() if name is None else name
        self.refused(world, "webshop", name)
        self.refused(world, "blog", name)
        world.end_program()
        self.refused(world, "webshop", name)
        self.check_fake(world)

    def test_no_name(self):
        world = self.world()
        self.named(world, "webshop")
        with open(os.path.join(world.kept, ME)) as file:
            self.assertEqual(file.read().strip(), "webshop")

    def test_only_other_chats_have_names(self):
        world = self.world()
        world.note("My own", OTHER)
        self.named(world, "webshop")
        self.assertEqual(world.name(OTHER), "My own")

    def test_own_name_also_after_a_restart(self):
        world = self.world()
        self.named(world, "webshop")
        self.named(world, "blog")
        world.end_program()
        self.named(world, "newsletter")

    def test_a_name_a_person_removed(self):
        world = self.world()
        world.note("My own")
        world.note("")
        self.named(world, "webshop")

    def test_a_persons_name(self):
        world = self.world()
        world.record([world.turn(world.start)])
        world.note("My own name")
        self.persons(world)

    def test_codex_title(self):
        world = self.world()
        world.title()
        self.named(world, "webshop")
        self.named(world, "blog")

    def test_codex_title_with_any_number_of_digits(self):
        for digits in (0, 1, 2, 3, 6, 7, 9):
            with self.subTest(digits=digits):
                world = self.world()
                world.record([world.turn(world.start, digits)])
                world.note("Fix it", at=later(world.start, 5), digits=digits)
                self.named(world, "webshop")

    def test_the_thirty_seconds(self):
        for seconds, is_codex in [(0.2, True), (29.5, True), (30, True), (30.5, False), (31, False), (-2, False), (-40, False)]:
            with self.subTest(seconds=seconds):
                world = self.world()
                world.start = world.start.replace(microsecond=0)
                world.title("Fix it", after=seconds)
                if is_codex:
                    self.named(world, "webshop")
                else:
                    self.persons(world)

    def test_title_in_a_later_turn(self):
        world = self.world()
        world.record([world.turn(world.start), world.turn(later(world.start, 600)), world.turn(later(world.start, 900))])
        world.note("Fix it", at=later(world.start, 603))
        self.named(world, "webshop")

    def test_time_zone_and_an_old_folder(self):
        for zone in ("Asia/Kolkata", "America/Los_Angeles"):
            with self.subTest(zone=zone):
                world = self.world(env={"TZ": zone})
                world.record([world.turn(world.start)], day="2025/02/03")
                world.note("Fix it", at=later(world.start, 3))
                self.named(world, "webshop")

    def test_a_second_name_soon_after_a_turn_is_a_persons(self):
        world = self.world()
        world.title("Fix it", after=2)
        world.note("My own", at=later(world.start, 6))
        self.persons(world)

    def test_the_very_first_name_counts_even_when_removed(self):
        world = self.world()
        world.record([world.turn(world.start), world.turn(later(world.start, 600))])
        world.note("My own", at=later(world.start, 300))
        world.note("", at=later(world.start, 400))
        world.note("Mine again", at=later(world.start, 603))
        self.persons(world)

    def test_a_person_brings_back_codex_title(self):
        world = self.world()
        world.title("Fix it")
        self.named(world, "webshop")
        world.note("Fix it")
        self.persons(world)

    def branch(self, world, name, after):
        """This chat is a branch of another one, made as many seconds after the start, and then gets its first name."""
        world.record([compact({"timestamp": stamp(later(world.start, after - 0.02)), "type": "session_meta",
                               "payload": {"id": ME, "forked_from_id": OTHER}}).encode()])
        world.note(name, at=later(world.start, after))

    def test_a_branch_of_a_chat_the_program_named(self):
        world = self.world()
        world.fake.open = [ME, OTHER]
        self.named(world, "webshop", thread=OTHER)
        world.start = now()
        self.branch(world, "webshop", after=0.1)
        self.named(world, "blog")
        self.assertEqual(world.name(OTHER), "webshop")

    def test_a_branch_of_a_chat_codex_named(self):
        world = self.world()
        world.record([world.turn(later(world.start, -50))], OTHER)
        world.note("Fix it", OTHER, at=later(world.start, -45))
        self.branch(world, "Fix it", after=1)
        self.named(world, "webshop")

    def test_a_branch_of_a_chat_a_person_named(self):
        """Codex also makes a branch when the person changes the folder with /cd: they still see their name."""
        for label, first in (("the program", "webshop"), ("codex", "Fix it"), ("nobody", None)):
            with self.subTest("named before by " + label):
                world = self.world()
                world.fake.open = [ME, OTHER]
                world.record([world.turn(later(world.start, -50))], OTHER)
                if label == "codex":
                    world.note(first, OTHER, at=later(world.start, -45))
                elif first:
                    self.named(world, first, thread=OTHER)
                    world.start = now()
                world.note("My own", OTHER, at=later(world.start, 0.1))
                self.branch(world, "My own", after=0.2)
                self.persons(world)

    def test_a_person_names_a_branch(self):
        for label, at in (("an older name of the original", -50), ("a later name of the original", 200)):
            with self.subTest(label):
                world = self.world()
                world.note("Shop", OTHER, at=later(world.start, -60))
                world.note("My own", OTHER, at=later(world.start, at))
                if at < 0:
                    world.note("Blog", OTHER, at=later(world.start, -20))
                self.branch(world, "My own", after=100)
                self.persons(world)

    def test_a_person_gives_a_branch_the_name_its_original_got_later(self):
        world = self.world()
        world.fake.open = [ME, OTHER]
        self.branch(world, "", after=1)
        os.unlink(world.index)
        self.named(world, "webshop", thread=OTHER)
        world.note("webshop")
        self.refused(world, "blog", "webshop")

    def test_codex_knows_a_name_that_is_not_in_the_list(self):
        for listed in (False, True):
            with self.subTest(listed=listed):
                world = self.world()
                if listed:
                    self.named(world, "webshop")
                world.fake.shown = "My own"
                self.persons(world, "My own")

    def test_the_turn_of_another_chat_does_not_count(self):
        world = self.world()
        world.record([world.turn(later(world.start, -300))])
        world.record([world.turn(world.start)], OTHER)
        world.note("My own", at=later(world.start, 2))
        self.persons(world)

    def test_text_that_looks_like_the_start_of_a_turn(self):
        for kind, payload in [
            ("quoted", lambda start: {"type": "message", "text": compact(start)}),
            ("a word", lambda start: {"type": "user_message", "message": "task_started"}),
            ("inside", lambda start: {"type": "output", "item": start}),
            ("another type of line", lambda start: {"type": "task_started"}),
        ]:
            with self.subTest(kind):
                world = self.world()
                near = stamp(later(world.start, 300), 3)
                start = {"timestamp": near, "type": "event_msg", "payload": {"type": "task_started"}}
                line = {"timestamp": near, "type": "event_msg" if kind == "a word" else "response_item", "payload": payload(start)}
                world.record([world.turn(world.start), compact(line).encode()])
                world.note("My own", at=later(world.start, 303))
                self.persons(world)

    def test_record_with_rubbish(self):
        for line in (
            b"", b"null", b"[]", b"7", b'"task_started"', b"\xff\xfe\x00 task_started", b"[" * 20000 + b'"task_started"',
            b'{"type":"event_msg","payload":"task_started"}', b'{"type":"event_msg","payload":null,"x":"task_started"}',
            b'{"timestamp":7,"type":"event_msg","payload":{"type":"task_started"}}',
            b'{"type":"event_msg","payload":{"type":"task_started"}}',
            b'{"timestamp":"yesterday","type":"event_msg","payload":{"type":"task_started"}}',
            b'{"timestamp":"2026-12-23T11:57:32.893Z","type":"event_msg","payload":{"type":"task_sta',
            b'{"type":"response_item","payload":{"text":"task_started ' + b"x" * 20000000 + b'"}}',
        ):
            with self.subTest(line=line[:80]):
                world = self.world()
                world.record([line, world.turn(world.start), line])
                world.note("Fix it", at=later(world.start, 2))
                self.named(world, "webshop")

    def test_can_not_tell(self):
        def no_record(world):
            shutil.rmtree(os.path.join(world.home, "sessions"))

        def no_turn(world):
            world.record([b"{}"])

        def not_a_file(world):
            path = world.record([])
            os.unlink(path)
            os.mkdir(path)

        def not_a_folder(world):
            no_record(world)
            with open(os.path.join(world.home, "sessions"), "w"):
                pass

        def not_readable(world):
            os.chmod(world.record([world.turn(world.start)]), 0)

        for spoil in [no_record, no_turn, not_a_file, not_a_folder] + ([] if IS_ROOT else [not_readable]):
            with self.subTest(spoil.__name__):
                world = self.world()
                world.title("Fix it")
                spoil(world)
                self.persons(world)

    def test_title_without_a_usable_time(self):
        fields = ('', ',"updated_at":null', ',"updated_at":7', ',"updated_at":"soon"')
        for time_field, fake in ((field, fake) for field in fields for fake in (True, False)):
            with self.subTest(time_field=time_field, fake=fake):
                world = self.world(fake=fake)
                world.record([world.turn(world.start)])
                world.append(('{"id":"%s","thread_name":"Fix it"%s}\n' % (ME, time_field)).encode())
                self.persons(world)

    def test_a_person_takes_over(self):
        world = self.world()
        self.named(world, "webshop")
        world.note("My own")
        self.persons(world)

    def test_a_person_takes_over_before_the_answer(self):
        world = self.world()
        world.fake.after_set = lambda: world.note("My own")
        world.call("webshop")
        world.fake.after_set = None
        self.assertEqual(world.name(), "My own")
        self.persons(world)

    def test_a_person_takes_over_while_the_program_looks_at_the_list(self):
        world = self.world()
        self.named(world, "webshop")
        world.fake.before[LIST] = lambda: world.note("My own")
        world.call("blog")
        world.fake.before.clear()
        self.assertEqual(world.name(), "My own")
        self.persons(world)

    def test_a_person_gives_an_earlier_name_of_the_program(self):
        world = self.world()
        self.named(world, "webshop")
        self.named(world, "blog")
        world.note("webshop")
        self.refused(world, "newsletter", "webshop")
        self.refused(world, "blog", "webshop")

    def test_a_person_changes_the_name_and_changes_it_back(self):
        world = self.world()
        self.named(world, "webshop")
        world.note("My own")
        self.refused(world, "blog", "My own")
        world.note("webshop")
        self.refused(world, "blog", "webshop")

    def test_asking_for_a_persons_name_does_not_make_it_the_programs(self):
        world = self.world()
        world.note("webshop")
        _, text = world.call("webshop")
        self.assertIn("webshop", text)
        self.assertEqual(world.fake.sets(), [])
        self.refused(world, "blog", "webshop")

    def test_asking_for_a_name_a_person_gives_later(self):
        world = self.world()
        world.note("My own")
        self.refused(world, "webshop", "My own")
        world.note("webshop")
        self.refused(world, "blog", "webshop")

    def test_the_name_the_program_gave_another_chat(self):
        world = self.world()
        world.fake.open = [ME, OTHER]
        self.named(world, "webshop", thread=OTHER)
        world.fake.open = [ME]
        world.note("webshop")
        self.refused(world, "blog", "webshop")

    def test_names_with_unusual_characters(self):
        names = ("Größe 🛒", "one\u2028two", "one\u0085two", 'say "hi" \\ {}', "%s {0}")
        for name, fake in ((name, fake) for name in names for fake in (True, False)):
            with self.subTest(name=name, fake=fake):
                world = self.world(fake=fake, env={"LC_ALL": "en_US.ISO8859-1", "PYTHONUTF8": "0"})
                self.named(world, "webshop") if fake else self.asked(world, "webshop")
                world.note(name)
                self.refused(world, "blog", *([name] if name.isprintable() and '"' not in name else []))

    def test_a_name_with_half_a_character(self):
        world = self.world()
        self.named(world, "webshop")
        world.append(('{"id":"%s","thread_name":"mine \\ud83d","updated_at":"%s"}\n' % (ME, stamp(now()))).encode())
        self.refused(world, "blog", "mine")


class SettingIt(Case):  # rule 4
    def test_already_the_name(self):
        world = self.world()
        self.named(world, "webshop")
        failed, text = world.call("Webshop")
        self.assertFalse(failed, text)
        self.assertTrue(holds(text, "webshop"), text)
        self.assertEqual(len(world.fake.sets()), 1)
        self.named(world, "blog")

    def test_a_talkative_server(self):
        for way in ("noise", "fragments", "bytewise"):
            with self.subTest(way):
                world = self.world()
                world.fake.noise = True
                setattr(world.fake, way, True)
                self.named(world, "webshop")
                self.named(world, "blog")

    def test_a_very_long_list(self):
        world = self.world()
        world.fake.open = ["01a2a2c5-0000-7000-8000-%012d" % number for number in range(3000)] + [ME]
        self.named(world, "webshop")

    def test_a_long_codex_home(self):
        world = self.world(home="long-" * 20 + "/" + "path-" * 20)
        self.assertGreater(len(world.fake.path), 200)
        self.named(world, "webshop")
        self.named(world, "blog")
        world.note("My own")
        self.refused(world, "webshop", "My own")

    def test_two_chats_with_one_program(self):
        world = self.world()
        world.fake.open = [ME, OTHER]
        self.named(world, "webshop")
        self.named(world, "blog", thread=OTHER)
        self.named(world, "webshop-two")
        self.named(world, "blog-two", thread=OTHER)


class NoServer(Case):  # rule 5
    def test_the_ways_to_have_no_server(self):
        def dead(world):
            world.fake.stop(keep_file=True)

        def missing(world):
            world.fake.stop()

        def not_open(world):
            world.fake.open = [OTHER]

        def nothing_open(world):
            world.fake.open = []

        for way in (dead, missing, not_open, nothing_open):
            with self.subTest(way.__name__):
                world = self.world()
                way(world)
                self.asked(world, "Web Shop", "web-shop")
                self.check_fake(world)

    def test_a_codex_home_that_is_no_full_path(self):
        """Codex means it from the folder of the person, and this program runs in another one."""
        world = self.world(fake=False)
        world.note("My own")
        for home in ("codex", ".", "./codex", "~/codex"):
            with self.subTest(home=home):
                world.end_program()
                world.env = {"CODEX_HOME": home}
                before = world.tree()
                self.refused(world, "webshop", "CODEX_HOME", home)
                self.assertEqual(world.tree(), before)

    def test_long_codex_home(self):
        world = self.world(fake=False, home="long-" * 20 + "/" + "path-" * 20)
        self.asked(world, "webshop")

    def test_the_name_with_the_prefix(self):
        world = self.world(fake=False)
        world.prefix(b"mac")
        self.asked(world, "webshop", "mac-webshop")

    def test_what_the_model_set_is_the_programs(self):
        world = self.world(fake=False)
        for topic in ("webshop", "blog", "newsletter"):
            self.asked(world, topic)
            world.note(topic)
            world.end_program()

    def test_already_the_name(self):
        world = self.world(fake=False)
        self.asked(world, "webshop")
        world.note("webshop")
        failed, text = world.call("webshop")
        self.assertFalse(failed, text)
        self.assertNotIn("set_thread_title", text)

    def test_the_model_never_did_it(self):
        for kind in ("none", "codex", "own by the server", "own by the model"):
            with self.subTest(kind):
                world = self.world()
                if kind == "codex":
                    world.title()
                elif kind == "own by the server":
                    self.named(world, "first")
                world.fake.open = []
                if kind == "own by the model":
                    self.asked(world, "first")
                    world.note("first")
                self.asked(world, "webshop")
                self.asked(world, "blog")
                world.end_program()
                self.asked(world, "newsletter")
                world.fake.open = [ME]
                self.named(world, "webshop")

    def test_a_persons_name_stays(self):
        world = self.world(fake=False)
        world.note("My own")
        self.refused(world, "webshop", "My own")
        world.note("webshop")
        self.refused(world, "blog", "webshop")

    def test_a_person_takes_over(self):
        world = self.world(fake=False)
        self.asked(world, "webshop")
        world.note("My own")
        self.refused(world, "webshop", "My own")
        self.refused(world, "blog", "My own")

    def test_a_person_gives_an_earlier_name_of_the_program(self):
        world = self.world(fake=False)
        for topic in ("webshop", "blog"):
            self.asked(world, topic)
            world.note(topic)
        world.note("webshop")
        self.refused(world, "newsletter", "webshop")

    def test_a_person_gives_a_name_the_model_was_once_asked_for(self):
        world = self.world()
        world.fake.open = []
        self.asked(world, "webshop")
        world.fake.open = [ME]
        self.named(world, "blog")
        world.note("webshop")
        self.refused(world, "newsletter", "webshop")


class NoDoubles(Case):  # rule 6
    def test_another_open_chat_has_the_name(self):
        world = self.world()
        world.fake.open = [OTHER, ME]
        self.named(world, "first")
        world.note("webshop", OTHER)
        self.refused(world, "Webshop", "webshop")
        self.assertEqual(world.name(), "first")
        self.named(world, "webshop-two")

    def test_a_refused_double_that_a_person_gives_later(self):
        world = self.world()
        world.fake.open = [OTHER, ME]
        self.named(world, "first")
        world.note("webshop", OTHER)
        self.refused(world, "webshop")
        world.note("webshop")
        self.refused(world, "blog", "webshop")

    def test_this_chat_is_not_in_the_list(self):
        world = self.world()
        world.fake.open = [OTHER]
        world.note("webshop", OTHER)
        self.refused(world, "webshop", "webshop")
        self.asked(world, "blog")

    def test_chats_that_do_not_count(self):
        world = self.world()
        world.fake.open = [ME, OTHER]
        world.note("webshop", THIRD)  # not open
        world.note("webshop", OTHER)  # had it earlier
        world.note("blog", OTHER)
        world.note("newsletter", OTHER)
        world.note("", OTHER)
        self.named(world, "webshop")
        self.named(world, "blog")
        self.named(world, "newsletter")


class WhoAsks(Case):  # rule 7
    def nothing_written(self, metas):
        for fake in (True, False):
            for label, meta in metas:
                with self.subTest(label, fake=fake):
                    world = self.world(fake=fake)
                    if fake and isinstance(meta, dict) and isinstance(meta.get("threadId"), str):
                        world.fake.open.append(meta["threadId"])
                    before = world.tree()
                    self.refused(world, "webshop", meta=meta)
                    self.assertEqual(world.tree(), before)

    def test_subagents(self):
        user, sub = {"thread_source": "user"}, {"thread_source": "subagent"}
        self.nothing_written([
            ("another session", {"threadId": ME, "sessionId": OTHER, "x-codex-turn-metadata": user}),
            ("another session, no metadata", {"threadId": ME, "sessionId": OTHER}),
            ("source", {"threadId": ME, "sessionId": ME, "x-codex-turn-metadata": sub}),
            ("both", {"threadId": ME, "sessionId": OTHER, "x-codex-turn-metadata": sub}),
        ])

    def test_odd_thread_ids(self):
        odd = ["../../x", "..", ".", "", "a/b", "/tmp/x", ME + "/x", ME + "\n", ME + "\x00", "prefix", 7, None, True, [ME], {"a": ME},
               "x" * 5000, "\ud83d"]
        self.nothing_written([(repr(thread)[:40], {"threadId": thread, "sessionId": thread,
                                                   "x-codex-turn-metadata": {"thread_source": "user"}}) for thread in odd])

    def test_no_thread_id(self):
        self.nothing_written([("empty", {}), ("only a session", {"sessionId": ME}), ("a list", [ME]), ("a word", ME)])

    def test_no_meta(self):
        world = self.world()
        before = world.tree()
        answer = world.request("tools/call", {"name": "name_session", "arguments": {"topic": "webshop"}})
        self.assertTrue(answer["result"]["isError"])
        self.assertEqual(world.tree(), before)


STAGES = ("upgrade", "initialize", LIST, READ, SET)
KINDS = ("silent", "close", "error", "not json", "odd json", "not utf-8", "raw bytes", "endless frame", "chatter")


class ServerFaults(Case):  # rule 8
    """Every fault on its own takes up to 12 seconds, so all of them run at the same time and the tests look at the results."""

    @classmethod
    def setUpClass(cls):
        cls.pool = concurrent.futures.ThreadPoolExecutor(24)
        cls.runs = {}
        for stage in STAGES:
            for kind in KINDS:
                cls.runs["own", stage, kind] = cls.pool.submit(cls.run_one, stage, kind, False)
        for kind in KINDS:
            cls.runs["person", SET, kind] = cls.pool.submit(cls.run_one, SET, kind, True)
        for stage in ("upgrade", LIST):
            for kind in ("close", "error"):
                cls.runs["person", stage, kind] = cls.pool.submit(cls.run_one, stage, kind, True)
        for kind in ('answer "result":null', 'answer "result":[]', 'answer "result":{"data":null}', 'answer "result":{"data":7}',
                     'answer "result":{}', 'answer "error":"x"', 'answer "error":null'):
            cls.runs["own", LIST, kind] = cls.pool.submit(cls.run_one, LIST, kind, False)

    @classmethod
    def tearDownClass(cls):
        cls.pool.shutdown()

    @staticmethod
    def run_one(stage, kind, person):
        """First a name, then a call with the fault, then one without it. Returns what went wrong."""
        world, wrong = World(), []
        try:
            failed, text = world.call("first")
            if failed or world.name() != "first":
                return ["the first call did not work: " + text]
            world.fake.fault = (stage, kind)
            began = time.monotonic()
            failed, text = world.call("second")
            took = time.monotonic() - began
            if not failed:
                wrong.append("isError is false: " + text)
            if world.name() != "first":
                wrong.append("the name changed to " + world.name())
            if took > LIMIT:
                wrong.append("it took %.1f seconds" % took)
            world.fake.fault = None
            if person:
                world.note("second")
                failed, text = world.call("third")
                if not failed or world.name() != "second":
                    wrong.append("a person gave the name of the failed attempt, and the program replaced it: " + text)
            else:
                failed, text = world.call("third")
                if failed or world.name() != "third":
                    wrong.append("the next call did not work: " + text)
            wrong += world.fake.problems
        except AssertionError as error:
            wrong.append(str(error))
        finally:
            world.close()
        return wrong

    def look(self, who, stage):
        for (whose, where, kind), run in self.runs.items():
            if (whose, where) == (who, stage):
                with self.subTest(kind):
                    self.assertEqual(run.result(), [])

    def test_during_the_upgrade(self):
        self.look("own", "upgrade")

    def test_during_initialize(self):
        self.look("own", "initialize")

    def test_during_the_list(self):
        self.look("own", LIST)

    def test_while_reading_the_name(self):
        self.look("own", READ)

    def test_while_setting_the_name(self):
        self.look("own", SET)

    def test_a_person_gives_the_name_after_a_failed_set(self):
        self.look("person", SET)

    def test_a_person_gives_the_name_after_an_earlier_fault(self):
        self.look("person", "upgrade")
        self.look("person", LIST)

    def test_set_but_not_answered(self):
        """The server noted the name and closed before it answered: the name is the program's, not a person's."""
        world = self.world()
        self.named(world, "first")
        world.fake.fault = (SET, "applied, close")
        world.call("second")
        self.assertEqual(world.name(), "second")
        world.fake.fault = None
        self.named(world, "third")

    @unittest.skipIf(IS_ROOT, "root can read everything")
    def test_the_list_can_not_be_read_after_a_failed_set(self):
        world = self.world()
        self.named(world, "first")
        world.fake.fault = (SET, "error")
        world.fake.before_fault = lambda: os.chmod(world.index, 0)
        failed, _ = world.call("second")
        self.assertTrue(failed)
        os.chmod(world.index, 0o600)
        world.fake.fault = world.fake.before_fault = None
        world.note("second")
        self.refused(world, "third", "second")

    def test_many_slow_answers(self):
        """Each comes in time, but all together they take too long: then no name is set."""
        world = self.world()
        self.named(world, "first")
        for method in ("initialize", LIST, READ):
            world.fake.before[method] = lambda: time.sleep(3)
        began = time.monotonic()
        self.refused(world, "second")
        self.assertLess(time.monotonic() - began, LIMIT)

    def test_codex_title_after_a_failed_set(self):
        world = self.world()
        world.title("Fix it")
        world.fake.fault = (SET, "error")
        failed, _ = world.call("webshop")
        self.assertTrue(failed)
        self.assertEqual(world.name(), "Fix it")
        world.fake.fault = None
        self.named(world, "webshop")


class BrokenFiles(Case):  # rule 8
    RUBBISH = (b"\nnull\n[]\n7\n\"x\"\n{ not json\n\xff\xfe\x00\n{}\n" + b"[" * 20000 + b"\n"
               b'{"id":7,"thread_name":"a"}\n{"id":["x"],"thread_name":"a"}\n{"thread_name":"a"}\n'
               b'{"id":"' + OTHER.encode() + b'"}\n{"id":"' + OTHER.encode() + b'","thread_name":7}\n'
               b'{"id":"' + OTHER.encode() + b'","thread_name":"half wri\n')

    def test_index_with_broken_lines_and_a_persons_name(self):
        world = self.world()
        world.fake.open = [ME, OTHER]
        world.append(self.RUBBISH)
        world.note("My own")
        world.append(self.RUBBISH)
        self.refused(world, "webshop", "My own")
        self.refused(world, "blog", "My own")

    def test_index_with_broken_lines_gives_an_answer(self):
        # Whether the chat may be named then is not clear from the rules, so only the answer and what it says count.
        world = self.world()
        world.fake.open = [ME, OTHER]
        world.append(self.RUBBISH)
        failed, text = world.call("webshop")
        self.assertEqual(world.name(), "" if failed else "webshop", text)
        self.assertTrue(world.request("tools/list")["result"]["tools"])

    def test_index_that_can_not_be_read(self):
        world = self.world()
        os.mkdir(world.index)
        failed, text = world.call("webshop")
        self.assertTrue(failed, text)
        self.assertEqual(world.fake.sets(), [])
        os.rmdir(world.index)
        self.named(world, "webshop")

    def test_own_name_and_an_index_that_can_not_be_read_for_a_while(self):
        world = self.world()
        self.named(world, "webshop")
        os.rename(world.index, world.index + ".away")
        os.mkdir(world.index)
        failed, text = world.call("blog")
        self.assertTrue(failed, text)
        self.assertEqual(len(world.fake.sets()), 1)
        os.rmdir(world.index)
        os.rename(world.index + ".away", world.index)
        self.named(world, "blog")

    @unittest.skipIf(IS_ROOT, "root can write everywhere")
    def test_unwritable_folder(self):
        for fake in (True, False):
            with self.subTest(fake=fake):
                world = self.world(fake=fake)
                if fake:
                    self.named(world, "first")
                else:
                    self.asked(world, "first")
                    world.note("first")
                files = [os.path.join(world.kept, name) for name in os.listdir(world.kept)]
                for path in files:
                    os.chmod(path, 0o400)
                os.chmod(world.kept, 0o500)
                lines = world.lines()
                failed, text = world.call("second")
                self.assertTrue(failed, text)
                self.assertEqual(world.lines(), lines, "isError is true, but the chat was named")
                os.chmod(world.kept, 0o700)
                for path in files:
                    os.chmod(path, 0o600)
                if fake:
                    self.named(world, "third")
                else:
                    self.asked(world, "third")

    def test_a_file_in_place_of_the_folder(self):
        world = self.world()
        with open(world.kept, "w"):
            pass
        failed, text = world.call("webshop")
        self.assertTrue(failed, text)
        self.assertEqual(world.name(), "", "isError is true, but the chat was named")
        os.unlink(world.kept)
        self.named(world, "webshop")

    def test_rubbish_in_the_programs_own_file(self):
        for data in (b"", b"\xff\xfe\x00", b"null", b"{ not json", b"[" * 20000, b"\n\n\n"):
            with self.subTest(data=data[:12]):
                world = self.world()
                os.mkdir(world.kept)
                with open(os.path.join(world.kept, ME), "wb") as file:
                    file.write(data)
                world.note("My own")
                self.refused(world, "webshop", "My own")


class Protocol(Case):  # rules 8 and 9
    def test_initialize(self):
        for version in ("2025-06-18", "2024-11-05", "2099-01-01"):
            with self.subTest(version):
                world = self.world(fake=False)
                result = world.request("initialize", {"protocolVersion": version, "capabilities": {},
                                                      "clientInfo": {"name": "test", "version": "1"}})["result"]
                self.assertEqual(result["protocolVersion"], version)
                self.assertIn("tools", result["capabilities"])
                self.assertTrue(result["serverInfo"]["name"])

    def test_the_tool(self):
        tools = self.world(fake=False).request("tools/list")["result"]["tools"]
        self.assertEqual([tool["name"] for tool in tools], ["name_session"])
        self.assertEqual(tools[0]["inputSchema"]["type"], "object")
        self.assertEqual(list(tools[0]["inputSchema"]["properties"]), ["topic"])

    def test_unknown_methods(self):
        world = self.world(fake=False)
        for number, method in [(0, "resources/list"), ("abc", "no/such"), (5, "")]:
            with self.subTest(method):
                answer = world.request(method, {}, number)
                self.assertIsInstance(answer["error"]["code"], int)
                self.assertTrue(answer["error"]["message"])
                self.assertNotIn("result", answer)

    def test_request_numbers_zero_and_words(self):
        world = self.world(fake=False)
        for number in (0, "abc", -1, 2 ** 53):
            self.assertIn("result", world.request("tools/list", {}, number))

    def test_notifications_get_no_answer(self):
        world = self.world(fake=False)
        for message in ({"method": "notifications/initialized"}, {"method": "notifications/cancelled", "params": {"requestId": 1}},
                        {"method": "no/such"}, {"method": "tools/list"}):
            world.send(json.dumps(dict(message, jsonrpc="2.0")).encode())
        self.assertIn("result", world.request("tools/list"))
        with self.assertRaisesRegex(AssertionError, "no answer"):
            world.receive(0.3)

    def test_broken_input_is_skipped(self):
        for line in (b"", b"   ", b"not json", b'{"jsonrpc":"2.0","id":1,', b"\xff\xfe\x00", b"[" * 100000, b"\xe2\x80\xa8"):
            with self.subTest(line=line[:20]):
                world = self.world()
                world.send(line)
                self.assertIn("result", world.request("tools/list"))
                self.named(world, "webshop")

    def test_json_that_is_no_request(self):
        # An error with the id null is a fair answer to these; the program must only stay in step.
        for line in (b"null", b"7", b'"x"', b"[]", b"[1]", b"{}", b'{"jsonrpc":"2.0"}'):
            with self.subTest(line=line):
                world = self.world()
                world.send(line)
                world.send(b'{"jsonrpc":"2.0","id":"after","method":"tools/list"}')
                answer = world.receive()
                if answer.get("id") is None:
                    self.assertIn("error", answer)
                    answer = world.receive()
                self.assertEqual(answer["id"], "after")

    def test_calls_with_odd_params(self):
        meta = {"threadId": ME, "sessionId": ME}
        for params in (None, [], "x", 7, {}, {"name": "name_session"}, {"name": "name_session", "_meta": meta},
                       {"name": "name_session", "arguments": None, "_meta": meta},
                       {"name": "name_session", "arguments": ["webshop"], "_meta": meta},
                       {"name": "name_session", "arguments": {}, "_meta": meta},
                       {"name": "no_such_tool", "arguments": {"topic": "webshop"}, "_meta": meta},
                       {"name": ["name_session"], "arguments": {"topic": "webshop"}, "_meta": meta}):
            with self.subTest(params=params):
                world = self.world()
                answer = world.request("tools/call", params)
                self.assertTrue("error" in answer or answer["result"]["isError"], answer)
                self.assertEqual(world.fake.sets(), [])
                self.named(world, "webshop")
        for metadata in (None, "x", [], 7):
            with self.subTest(metadata=metadata):
                world = self.world()
                world.call("webshop", meta=dict(meta, **{"x-codex-turn-metadata": metadata}))

    def test_it_ends_when_the_input_ends(self):
        world = self.world(fake=False)
        world.request("tools/list")
        world.process.stdin.close()
        self.assertEqual(world.process.wait(5), 0)


if __name__ == "__main__":
    unittest.main()
