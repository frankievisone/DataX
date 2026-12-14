"""Offline sentence embeddings for plain-words trait search (Phase 3c).

A model folder (on the drive: data/models/<name>/) holds:

    embedder.json   {"format": 1, "model": "model.onnx", "vocab": "vocab.txt", "max_len": 128,
                     "dim": 384, "pooling": "mean" | "cls", "normalize": true,
                     "query_prefix": "", "passage_prefix": "",
                     "inputs": {"input_ids": ..., "attention_mask": ..., "token_type_ids": ... or null},
                     "output": "last_hidden_state"}
    model.onnx      a BERT-style encoder exported to ONNX
    vocab.txt       its WordPiece vocabulary (engine/audience_engine/tokenizer.py)

Each text is run on its own (batch of one, no padding), so results don't depend on what else
is in a batch, and the Rust port (core/src/embed.rs) can do exactly the same. The build
pipeline embeds every trait's search text as a "passage"; the app embeds what the user
types as a "query". Python runs the model with onnxruntime, Rust with tract; their vectors
agree to about 1e-5 (tests/test_embedder.py, core/tests/embed.rs).

onnxruntime is imported only when a model is actually used, so everything else works
without it.
"""
from __future__ import annotations

import json
import os
from typing import Iterable

import numpy as np

from .tokenizer import WordPiece

CONFIG = "embedder.json"


def find_model_dir(models_root: str) -> str | None:
    """The first folder under data/models/ (by name) that has an embedder.json, if any."""
    if not os.path.isdir(models_root):
        return None
    for name in sorted(os.listdir(models_root)):
        d = os.path.join(models_root, name)
        if os.path.isfile(os.path.join(d, CONFIG)):
            return d
    return None


class Embedder:
    def __init__(self, model_dir: str):
        with open(os.path.join(model_dir, CONFIG), encoding="utf-8") as f:
            cfg = json.load(f)
        if cfg.get("format") != 1:
            raise ValueError(f"{CONFIG}: unsupported format {cfg.get('format')!r}")
        if cfg.get("pooling", "mean") not in ("mean", "cls"):
            raise ValueError(f"{CONFIG}: pooling must be 'mean' or 'cls'")
        self.cfg = cfg
        self.dir = model_dir
        self.name = cfg.get("name", os.path.basename(model_dir))
        self.dim = int(cfg["dim"])
        self.max_len = int(cfg.get("max_len", 128))
        self.tokenizer = WordPiece.from_file(os.path.join(model_dir, cfg.get("vocab", "vocab.txt")))
        self._session = None

    def _run(self):
        if self._session is None:
            import onnxruntime as ort  # only needed when a model is used

            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 1  # same arithmetic order on every machine
            opts.inter_op_num_threads = 1
            self._session = ort.InferenceSession(os.path.join(self.dir, self.cfg.get("model", "model.onnx")),
                                                 sess_options=opts, providers=["CPUExecutionProvider"])
        return self._session

    def embed_one(self, text: str, kind: str = "query") -> np.ndarray:
        prefix = self.cfg.get("query_prefix" if kind == "query" else "passage_prefix", "") or ""
        ids = self.tokenizer.encode(prefix + text, max_len=self.max_len).ids
        n = len(ids)
        names = self.cfg["inputs"]
        feeds = {names["input_ids"]: np.array([ids], dtype=np.int64),
                 names["attention_mask"]: np.ones((1, n), dtype=np.int64)}
        if names.get("token_type_ids"):
            feeds[names["token_type_ids"]] = np.zeros((1, n), dtype=np.int64)
        hidden = self._run().run([self.cfg.get("output", "last_hidden_state")], feeds)[0][0]  # [tokens, dim]
        if hidden.shape != (n, self.dim):
            raise ValueError(f"model output has shape {hidden.shape}, expected ({n}, {self.dim})")
        v = hidden[0] if self.cfg.get("pooling", "mean") == "cls" else hidden.astype(np.float64).mean(axis=0)
        v = np.asarray(v, dtype=np.float64)
        if self.cfg.get("normalize", True):
            norm = float(np.sqrt(np.sum(v * v)))
            if norm > 0:
                v = v / norm
        return v.astype(np.float32)

    def embed(self, texts: Iterable[str], kind: str = "passage") -> np.ndarray:
        rows = [self.embed_one(t, kind) for t in texts]
        return np.vstack(rows) if rows else np.zeros((0, self.dim), dtype=np.float32)
