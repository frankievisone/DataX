"""Write a tiny stand-in sentence-embedding model for tests: tests/fixtures/standin-model/.

    python tests/golden/make_standin_model.py           # needs the `onnx` package (dev only)

The real model (Phase 3c) is still to be chosen. This one has the same shape as a BERT-style
sentence model exported to ONNX (inputs input_ids, attention_mask, token_type_ids; output
last_hidden_state [batch, tokens, dim]) but random weights, so its similarities mean nothing.
It exists so the whole path (tokenizer -> model -> pooling -> search blending, in Python and
in Rust) can be built and tested now; dropping in the real model is then a file change.

Folder layout, the same for the real model on the drive (data/models/<name>/):
    embedder.json   how to run it (see engine/audience_engine/embedder.py)
    model.onnx      the network
    vocab.txt       its WordPiece vocabulary
"""
import json
import os
import shutil
import sys

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, "tests", "fixtures", "standin-model")
VOCAB = os.path.join(ROOT, "tests", "golden", "tokenizer_vocab.txt")
DIM = 32
SEED = 20261214


def build(vocab_size: int):
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    rng = np.random.default_rng(SEED)
    words = rng.normal(0, 1, (vocab_size, DIM)).astype(np.float32)
    types = rng.normal(0, 0.1, (2, DIM)).astype(np.float32)
    w = (rng.normal(0, 1, (DIM, DIM)) / np.sqrt(DIM)).astype(np.float32)
    b = rng.normal(0, 0.1, (DIM,)).astype(np.float32)
    inits = [numpy_helper.from_array(words, "word_embeddings"), numpy_helper.from_array(types, "type_embeddings"),
             numpy_helper.from_array(w, "dense_w"), numpy_helper.from_array(b, "dense_b"),
             numpy_helper.from_array(np.array([-1], dtype=np.int64), "last_axis")]
    nodes = [
        helper.make_node("Gather", ["word_embeddings", "input_ids"], ["w_emb"]),
        helper.make_node("Gather", ["type_embeddings", "token_type_ids"], ["t_emb"]),
        helper.make_node("Add", ["w_emb", "t_emb"], ["emb"]),
        helper.make_node("MatMul", ["emb", "dense_w"], ["mm"]),
        helper.make_node("Add", ["mm", "dense_b"], ["pre"]),
        helper.make_node("Tanh", ["pre"], ["act"]),
        helper.make_node("Cast", ["attention_mask"], ["mask_f"], to=TensorProto.FLOAT),
        helper.make_node("Unsqueeze", ["mask_f", "last_axis"], ["mask_3d"]),
        helper.make_node("Mul", ["act", "mask_3d"], ["last_hidden_state"]),
    ]
    ids = [helper.make_tensor_value_info(n, TensorProto.INT64, ["batch", "tokens"])
           for n in ("input_ids", "attention_mask", "token_type_ids")]
    out = [helper.make_tensor_value_info("last_hidden_state", TensorProto.FLOAT, ["batch", "tokens", DIM])]
    graph = helper.make_graph(nodes, "standin_sentence_encoder", ids, out, inits)
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)], producer_name="audience-search tests")
    model.ir_version = 8
    onnx.checker.check_model(model)
    return model.SerializeToString()


def main() -> int:
    with open(VOCAB, encoding="utf-8") as f:
        n = sum(1 for _ in f)
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "model.onnx"), "wb") as f:
        f.write(build(n))
    shutil.copyfile(VOCAB, os.path.join(OUT, "vocab.txt"))
    config = {
        "format": 1,
        "name": "stand-in (random weights, for tests only)",
        "model": "model.onnx",
        "vocab": "vocab.txt",
        "max_len": 64,
        "dim": DIM,
        "pooling": "mean",
        "normalize": True,
        "query_prefix": "",
        "passage_prefix": "",
        "inputs": {"input_ids": "input_ids", "attention_mask": "attention_mask", "token_type_ids": "token_type_ids"},
        "output": "last_hidden_state",
    }
    with open(os.path.join(OUT, "embedder.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump(config, f, indent=2)
        f.write("\n")
    print(f"Wrote {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
