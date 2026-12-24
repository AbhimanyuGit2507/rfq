import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import likeness
from app.main import app

os.environ["INTERNAL_API_KEY"] = "test-sidecar-secret-key"
KEY = {"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}
needs_model = pytest.mark.skipif(
    not Path("/app/models/likeness").exists(), reason="the model is part of the image, not of a developer's machine"
)


def ask(lines: list[dict]) -> object:
    return TestClient(app).post("/v1/likeness", json={"lines": lines}, headers=KEY)


@needs_model
def test_the_item_meant_scores_highest_although_it_is_called_something_else() -> None:
    items = ["GREASE FITTING 1/4-28 STR", "HOSE CLAMP SS 1/2-1", "RETAINING RING EXTERNAL 1 IN", "PIPE NIPPLE BLK 1/2 X 4"]
    resp = ask([{"text": "snap ring for 1 inch shaft", "items": items}, {"text": "zerk 1/4-28 straight", "items": items}])
    assert resp.status_code == 200
    ring, zerk = resp.json()["scores"]
    assert ring.index(max(ring)) == 2
    assert zerk.index(max(zerk)) == 0


@needs_model
def test_scores_do_not_depend_on_what_else_is_asked() -> None:
    """Texts are padded to the longest of their group, which must not change an answer."""
    alone = ask([{"text": "ball valve brass 1 in", "items": ["VALVE BALL BRASS 1IN"]}]).json()["scores"][0][0]
    beside = ask([{"text": "ball valve brass 1 in", "items": ["VALVE BALL BRASS 1IN", "a very long item name " * 15]}]).json()["scores"][0][0]
    assert abs(alone - beside) < 0.01


@needs_model
def test_a_line_without_items_and_no_lines_at_all() -> None:
    assert ask([{"text": "x", "items": []}, {"text": "y", "items": ["z"]}]).json()["scores"][0] == []
    assert ask([]).json() == {"scores": []}


def test_too_much_at_once_is_refused() -> None:
    assert ask([{"text": "x", "items": ["y"] * 51}]).status_code == 422
    assert ask([{"text": "x", "items": ["y"]}] * 51).status_code == 422


def test_it_says_so_when_the_model_is_not_there(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(likeness, "MODEL_DIR", tmp_path)
    likeness.load.cache_clear()
    try:
        assert ask([{"text": "x", "items": ["y"]}]).status_code == 503
    finally:
        likeness.load.cache_clear()


def test_strangers_are_turned_away() -> None:
    assert TestClient(app).post("/v1/likeness", json={"lines": []}).status_code == 401
