import os

import pytest
from fastapi.testclient import TestClient

from server.core import Session, engine
from server.main import app

if not engine.url.database.startswith("quality_test"):
    raise RuntimeError("只允许在 quality_test 前缀的独立库执行测试")


@pytest.fixture
def db():
    with Session.begin() as session:
        yield session


@pytest.fixture
def client():
    with TestClient(app) as c:
        r = c.post("/api/login", json=dict(username="admin", password=os.environ["DEMO_PASSWORD"]))
        assert r.is_success, r.text
        yield c


@pytest.fixture
def login(client):
    def switch(username):
        r = client.post("/api/login", json=dict(username=username, password=os.environ["DEMO_PASSWORD"]))
        assert r.is_success, r.text
        return client

    return switch
