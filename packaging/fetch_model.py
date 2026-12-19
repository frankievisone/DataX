"""Download the search model from its official source, check it, and make a model folder.

    python packaging/fetch_model.py --out models/all-MiniLM-L6-v2

Run on the build machine (needs huggingface.co). Then build with
`python build/pipeline.py ... --model models/all-MiniLM-L6-v2`. The app never downloads
anything: the folder is copied onto the drive by the pipeline.

Model: sentence-transformers/all-MiniLM-L6-v2 (Apache-2.0), as the ONNX export published
by Xenova, pinned to one revision. Every file is checked against the SHA-256 below and the
script stops on any difference. These hashes were taken from a copy tested in session six
(the cloud session could not reach huggingface.co): a match here proves that copy is the
official file. Tested result: 98.2% top-5 on tests/search_eval (keywords alone then: 61.8%,
before the shared thesaurus and typo matching),
4 ms per search in Rust, identical rankings in Python and Rust.
"""
import argparse
import hashlib
import json
import os
import sys
import urllib.request

REPO = "Xenova/all-MiniLM-L6-v2"
REVISION = "751bff37182d3f1213fa05d7196b954e230abad9"
FILES = {  # path in the repo -> SHA-256
    "onnx/model.onnx": "759c3cd2b7fe7e93933ad23c4c9181b7396442a2ed746ec7c1d46192c469c46e",
    "tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
    "README.md": "63ea99bf681a2e9eda4f6a537d5ed8fda95d1677111656da37e9cfd080c3af02",
}
LICENSE_URL = "https://www.apache.org/licenses/LICENSE-2.0.txt"
LICENSE_SHA256 = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
CONFIG = {
    "format": 1,
    "name": "all-MiniLM-L6-v2 (sentence-transformers, Apache-2.0), ONNX export by Xenova",
    "source": f"https://huggingface.co/{REPO}/tree/{REVISION}",
    "model": "model.onnx",
    "vocab": "vocab.txt",
    "max_len": 256,
    "dim": 384,
    "pooling": "mean",
    "normalize": True,
    "query_prefix": "",
    "passage_prefix": "",
    "inputs": {"input_ids": "input_ids", "attention_mask": "attention_mask", "token_type_ids": "token_type_ids"},
    "output": "last_hidden_state",
}


def fetch(url: str, want: str) -> bytes:
    print(f"  {url}")
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    got = hashlib.sha256(data).hexdigest()
    if got != want:
        sys.exit(f"STOP: {url}\n  SHA-256 {got}\n  expected {want}\nNot the pinned file. Nothing was written.")
    return data


def vocab_from_tokenizer(tokenizer_json: bytes) -> str:
    """vocab.txt (one token per line, in id order) from a BERT tokenizer.json."""
    t = json.loads(tokenizer_json)
    m, norm = t["model"], t.get("normalizer") or {}
    if m.get("type") != "WordPiece" or m.get("continuing_subword_prefix") != "##" or not norm.get("lowercase"):
        sys.exit("STOP: tokenizer.json is not a lowercasing BERT WordPiece tokenizer.")
    items = sorted(m["vocab"].items(), key=lambda kv: kv[1])
    if [i for _, i in items] != list(range(len(items))):
        sys.exit("STOP: tokenizer.json vocabulary ids are not 0..n-1.")
    return "".join(tok + "\n" for tok, _ in items)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="new folder for the model")
    a = ap.parse_args(argv)
    if os.path.exists(a.out) and os.listdir(a.out):
        sys.exit(f"{a.out} exists and is not empty.")
    print("Downloading and checking:")
    base = f"https://huggingface.co/{REPO}/resolve/{REVISION}/"
    got = {path: fetch(base + path, sha) for path, sha in FILES.items()}
    licence = fetch(LICENSE_URL, LICENSE_SHA256)
    vocab = vocab_from_tokenizer(got["tokenizer.json"])
    os.makedirs(a.out, exist_ok=True)
    for name, data in (("model.onnx", got["onnx/model.onnx"]), ("MODEL-CARD.md", got["README.md"]),
                       ("LICENSE", licence), ("vocab.txt", vocab.encode("utf-8"))):
        with open(os.path.join(a.out, name), "wb") as f:
            f.write(data)
    with open(os.path.join(a.out, "embedder.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump(CONFIG, f, indent=2)
        f.write("\n")
    print(f"Model folder ready: {a.out}\nNext: python tests/test_tokenizer.py checks, then build with --model {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
