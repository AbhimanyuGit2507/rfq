"""How well catalog items fit what a buyer wrote, by a small language model that runs here on the processor.

The model is cross-encoder/ettin-reranker-17m-v1 (Apache 2.0), used as published. Nothing leaves this
machine and nothing is learned from what it is given. Its scores put suggestions in order. They must never
decide on an item: it is nearly blind to sizes and numbers, and as sure of a wrong item as of the right one.
"""

from __future__ import annotations

import math
from functools import lru_cache
from pathlib import Path
from threading import Lock
from typing import Callable

import numpy as np

from .turns import somebody_waits

MODEL_DIR = Path("/app/models/likeness")
MAX_TOKENS = 128
PAIRS_AT_ONCE = 64

Pair = tuple[str, str]
_one_at_a_time = Lock()


def available() -> bool:
    return (MODEL_DIR / "model.onnx").exists()


@lru_cache(maxsize=1)
def load() -> Callable[[list[Pair]], np.ndarray]:
    import onnxruntime as ort
    from safetensors.numpy import load_file
    from tokenizers import Tokenizer

    tokenizer = Tokenizer.from_file(str(MODEL_DIR / "tokenizer.json"))
    tokenizer.enable_truncation(MAX_TOKENS)
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id("[PAD]"), pad_token="[PAD]")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    session = ort.InferenceSession(str(MODEL_DIR / "model.onnx"), options, providers=["CPUExecutionProvider"])
    # The published file ends before the last three layers, which are applied below.
    dense, norm, out = (load_file(MODEL_DIR / f"{name}.safetensors") for name in ("dense", "norm", "out"))
    erf = np.vectorize(math.erf, otypes=[np.float32])

    def score(pairs: list[Pair]) -> np.ndarray:
        read = tokenizer.encode_batch(pairs)
        hidden = session.run(
            None,
            {
                "input_ids": np.array([r.ids for r in read], dtype=np.int64),
                "attention_mask": np.array([r.attention_mask for r in read], dtype=np.int64),
            },
        )[0][:, 0]
        x = hidden @ dense["linear.weight"].T
        x = 0.5 * x * (1 + erf(x / math.sqrt(2)))
        x = (x - x.mean(-1, keepdims=True)) / np.sqrt(x.var(-1, keepdims=True) + 1e-5)
        x = x * norm["norm.weight"] + norm["norm.bias"]
        return (x @ out["linear.weight"].T + out["linear.bias"])[:, 0]

    return score


def likeness(lines: list[tuple[str, list[str]]]) -> list[list[float]]:
    """One score per item of every line, higher is a better fit. Only scores of the same line compare."""
    with somebody_waits():
        return _likeness(lines)


def _likeness(lines: list[tuple[str, list[str]]]) -> list[list[float]]:
    pairs = [(text, item) for text, items in lines for item in items]
    scores = np.zeros(len(pairs))
    # Texts of about the same length go together, so that little time is spent on padding.
    order = sorted(range(len(pairs)), key=lambda i: len(pairs[i][0]) + len(pairs[i][1]))
    for start in range(0, len(order), PAIRS_AT_ONCE):
        part = order[start : start + PAIRS_AT_ONCE]
        # Reading documents and drawing quotes need the processor too.
        with _one_at_a_time:
            scores[part] = load()([pairs[i] for i in part])
    left = iter(scores.tolist())
    return [[round(next(left), 4) for _ in items] for _, items in lines]
