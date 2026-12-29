import math
import os
import threading
import time
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app import meaning, turns
from app.main import app

os.environ["INTERNAL_API_KEY"] = "test-sidecar-secret-key"
KEY = {"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}
needs_model = pytest.mark.skipif(
    not Path("/app/models/meaning").exists(), reason="the model is part of the image, not of a developer's machine"
)


def ask(kind: str, texts: list[str]) -> object:
    return TestClient(app).post("/v1/meaning", json={"kind": kind, "texts": texts}, headers=KEY)


def close(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b, strict=True))


@needs_model
def test_what_is_meant_lies_closest_although_no_word_is_the_same() -> None:
    names = ["Trash Can Liner, Black, 55 Gallon", "Hearing Protection Earplugs, Foam", "Hand Soap, Foaming, 1 Liter"]
    answer = ask("item", names).json()
    line = ask("line", ["garbage bags"]).json()["vectors"][0]
    scores = [close(line, v) for v in answer["vectors"]]
    assert scores.index(max(scores)) == 0
    assert answer["model"] == meaning.MODEL
    assert all(len(v) == 768 and math.isclose(close(v, v), 1, abs_tol=1e-3) for v in answer["vectors"])


@needs_model
def test_a_vector_does_not_depend_on_what_else_is_asked() -> None:
    alone = ask("item", ["Ball Valve, Brass, 1 in"]).json()["vectors"][0]
    beside = ask("item", ["Ball Valve, Brass, 1 in", "a very long item name " * 15]).json()["vectors"][0]
    assert close(alone, beside) > 0.999


@needs_model
def test_empty_texts_and_none_at_all() -> None:
    assert ask("line", []).json()["vectors"] == []
    assert len(ask("line", ["", "x"]).json()["vectors"]) == 2


def test_too_much_at_once_is_refused() -> None:
    assert ask("item", ["x"] * 129).status_code == 422
    assert ask("item", ["x" * 2001]).status_code == 422
    assert ask("other", ["x"]).status_code == 422


def test_it_says_so_when_the_model_is_not_there(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(meaning, "MODEL_DIR", tmp_path)
    meaning.load.cache_clear()
    try:
        assert ask("line", ["x"]).status_code == 503
    finally:
        meaning.load.cache_clear()


def test_strangers_are_turned_away() -> None:
    assert TestClient(app).post("/v1/meaning", json={"kind": "line", "texts": []}).status_code == 401


def test_items_wait_while_somebody_waits_for_a_line(monkeypatch: pytest.MonkeyPatch) -> None:
    read: list[str] = []

    def model(texts: list[str]) -> np.ndarray:
        read.append(texts[0])
        return np.ones((len(texts), meaning.SIZE))

    monkeypatch.setattr(meaning, "load", lambda: model)
    with turns.somebody_waits():
        items = threading.Thread(target=meaning.meaning, args=("item", ["bolt"]))
        items.start()
        time.sleep(0.2)
        assert read == []
        meaning.meaning("line", ["10 bolts"])
    items.join(5)
    assert [t.split(": ")[-1] for t in read] == ["10 bolts", "bolt"]


def test_items_are_read_after_a_while_on_a_busy_day() -> None:
    with turns.somebody_waits():
        from_ = time.monotonic()
        turns.give_way(0.1)
        assert 0.05 < time.monotonic() - from_ < 2
