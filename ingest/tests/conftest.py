"""Test fixtures. Database tests run against a throwaway mongod on a free port (or TEST_MONGODB_URI)."""
import glob
import os
import shutil
import socket
import subprocess
import tempfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

import pytest
from pymongo import MongoClient

from leadengine import schema

ATLAS = Path.home() / "Downloads" / "up-startup-intel"
MCA_DIR = Path.home() / "Downloads" / "solutionai-prospect-playbook" / "data" / "mca"


def _mongod_path():
    if os.environ.get("MONGOD_PATH"):
        return os.environ["MONGOD_PATH"]
    found = sorted(glob.glob(r"C:\Program Files\MongoDB\Server\*\bin\mongod.exe"), reverse=True)
    return found[0] if found else shutil.which("mongod")


@contextmanager
def _mongod(*args):
    """A mongod of our own on a free port, with its data in a temporary folder."""
    exe = _mongod_path()
    if not exe:
        pytest.skip("no mongod available")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    dbpath = tempfile.mkdtemp(prefix="lead-engine-pytest-")
    proc = subprocess.Popen([exe, "--dbpath", dbpath, "--port", str(port), "--bind_ip", "127.0.0.1", "--quiet", *args],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    uri = f"mongodb://127.0.0.1:{port}"
    for _ in range(100):
        try:
            MongoClient(uri, serverSelectionTimeoutMS=300).admin.command("ping")
            break
        except Exception:
            if proc.poll() is not None:
                raise RuntimeError(f"mongod exited with {proc.returncode}") from None
            time.sleep(0.1)
    try:
        yield uri
    finally:
        proc.terminate()
        try:                       # on Windows, exit waits for the disk: hundreds of test databases take a while
            proc.wait(timeout=60)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=60)
        shutil.rmtree(dbpath, ignore_errors=True)


@pytest.fixture(scope="session")
def mongo_uri():
    if os.environ.get("TEST_MONGODB_URI"):
        yield os.environ["TEST_MONGODB_URI"]
        return
    with _mongod() as uri:
        yield uri


@contextmanager
def restricted_login():
    """(admin's database, the application's): a server with access control, where the application's login has
    what ops/mongodb-access.md gives it on the collections the data side writes."""
    with _mongod("--auth") as uri:
        MongoClient(uri).admin.command("createUser", "root", pwd="test", roles=["root"])
        admin = MongoClient(uri, username="root", password="test")["t_auth"]
        schema.apply(admin)
        everything = ["find", "insert", "update", "remove"]
        may = {name: everything for name in schema.load_spec()["collections"]}
        may |= {name: ["find", "insert"] for name in ("consents", "activities", "source_records", "audit_log")}
        may |= {name: ["find", "insert", "update"] for name in ("suppressions", "locks")}
        admin.command("createRole", "leadEngineApp", roles=[], privileges=[
            {"resource": {"db": "t_auth", "collection": name}, "actions": actions} for name, actions in may.items()])
        admin.command("createUser", "app", pwd="test", roles=["leadEngineApp"])
        yield admin, MongoClient(uri, username="app", password="test", authSource="t_auth")["t_auth"]


@pytest.fixture
def db(mongo_uri):
    client = MongoClient(mongo_uri)
    database = client[f"t_{uuid.uuid4().hex[:10]}"]
    schema.apply(database)
    yield database
    client.drop_database(database.name)
    client.close()


class FakeRaw:
    """In-memory raw store with the same interface as FileRawStore."""

    def __init__(self):
        from leadengine.rawstore import FileRawStore
        self._dir = tempfile.mkdtemp(prefix="raw-")
        self._store = FileRawStore(self._dir)

    def put(self, data, **kw):
        return self._store.put(data, **kw)

    def get(self, ref):
        return self._store.get(ref)


@pytest.fixture
def raw():
    r = FakeRaw()
    yield r
    shutil.rmtree(r._dir, ignore_errors=True)


@pytest.fixture
def unsigned(monkeypatch):
    """The real rules as they were before a CA signed them, whether or not one has signed since."""
    _signed_by(monkeypatch, None, None)


@pytest.fixture
def signed(monkeypatch):
    """The real rules, signed by a CA."""
    _signed_by(monkeypatch, "CA A. Example, FCA 000000", "2026-12-01")


def _signed_by(monkeypatch, name, on):
    from leadengine.need import deadlines, schemes
    for module in (deadlines, schemes):
        load = module.load_rules
        monkeypatch.setattr(module, "load_rules", lambda *a, load=load, **kw: load(*a, **kw) | {"confirmed_by": name, "confirmed_on": on})
