"""What a text means, as a list of numbers: texts about the same thing lie close together, whatever words they use.

The model is google/embeddinggemma-2 (Apache 2.0) in the compact form that onnx-community published. It runs here on
the processor. Nothing leaves this machine and nothing is learned from what it is given. It finds items for a person or for a check to look at. It
must never decide on an item: a bolt of one length lies as close as a bolt of the next.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from threading import Lock
from typing import Callable, Literal

import numpy as np

from .turns import give_way, somebody_waits

MODEL_DIR = Path("/app/models/meaning")
#: Vectors of two models do not compare, so each is kept with this name.
MODEL = "embeddinggemma-2-q8"
SIZE = 768
MAX_TOKENS = 256
TEXTS_AT_ONCE = 16
#: Few, so that a line that comes in does not wait long.
ITEMS_AT_ONCE = 4
#: It could read pictures and sound too. The published file asks for them even where there are none.
NOTHING_ELSE = {f"{kind}_features": np.zeros((0, 512), np.float32) for kind in ("image", "video", "audio")}

Kind = Literal["line", "item"]
#: The model was trained with these words in front.
PREFIX: dict[Kind, str] = {"line": "task: search result | query: ", "item": "title: none | text: "}
_one_at_a_time = Lock()


def available() -> bool:
    return (MODEL_DIR / "model_quantized.onnx").exists()


@lru_cache(maxsize=1)
def load() -> Callable[[list[str]], np.ndarray]:
    import onnxruntime as ort
    from tokenizers import Tokenizer

    tokenizer = Tokenizer.from_file(str(MODEL_DIR / "tokenizer.json"))
    tokenizer.enable_truncation(MAX_TOKENS)
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id("<pad>"), pad_token="<pad>")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    session = ort.InferenceSession(str(MODEL_DIR / "model_quantized.onnx"), options, providers=["CPUExecutionProvider"])

    def read(texts: list[str]) -> np.ndarray:
        encoded = tokenizer.encode_batch(texts)
        ids = np.array([e.ids for e in encoded], dtype=np.int64)
        mask = np.array([e.attention_mask for e in encoded], dtype=np.int64)
        vectors = session.run(["sentence_embedding"], {"input_ids": ids, "attention_mask": mask, **NOTHING_ELSE})[0]
        return vectors / np.linalg.norm(vectors, axis=1, keepdims=True)

    return read


def meaning(kind: Kind, texts: list[str]) -> list[list[float]]:
    """One vector of length 1 for each text, in the order given."""
    if kind == "line":
        with somebody_waits():
            return _read(kind, texts, TEXTS_AT_ONCE)
    return _read(kind, texts, ITEMS_AT_ONCE)


def _read(kind: Kind, texts: list[str], at_once: int) -> list[list[float]]:
    vectors = np.zeros((len(texts), SIZE))
    # Texts of about the same length go together, so that little time is spent on padding.
    order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
    for start in range(0, len(order), at_once):
        part = order[start : start + at_once]
        if kind == "item":
            give_way()
        with _one_at_a_time:
            vectors[part] = load()([PREFIX[kind] + texts[i] for i in part])
    return np.round(vectors, 5).tolist()
