"""WordPiece tokenizer (Phase 3c prep): reference behaviour and the cases Rust must match."""
import json
import os
import subprocess
import sys

import pytest

from audience_engine.tokenizer import WordPiece, basic_tokenize

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GOLDEN = os.path.join(ROOT, "tests", "golden")


def test_cases_file_is_up_to_date():
    r = subprocess.run([sys.executable, os.path.join(GOLDEN, "make_tokenizer_cases.py"), "--check"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr


def test_basic_tokenize_rules():
    assert basic_tokenize("Homeowners in OHIO, interested!") == ["homeowners", "in", "ohio", ",", "interested", "!"]
    assert basic_tokenize("Café éclair") == ["cafe", "eclair"]  # accents gone, composed or not
    assert basic_tokenize("a​b­c") == ["abc"]  # format characters dropped
    assert basic_tokenize("a b c\td") == ["a", "b", "c", "d"]  # any space splits
    assert basic_tokenize("中国 x") == ["中", "国", "x"]
    assert basic_tokenize("ΟΔΟΣ") == ["οδοσ"]  # per-character lower case, like HF tokenizers
    assert basic_tokenize("́") == []


def test_wordpiece_and_encode():
    tok = WordPiece.from_file(os.path.join(GOLDEN, "tokenizer_vocab.txt"))
    assert tok.tokenize("playing players") == ["play", "##ing", "play", "##ers"]
    assert tok.tokenize("🐶") == ["[UNK]"]
    assert tok.tokenize("x" * 101) == ["[UNK]"]
    enc = tok.encode("solar " * 50, max_len=8)
    assert enc.tokens == ["[CLS]"] + ["solar"] * 6 + ["[SEP]"]
    assert enc.ids[0] == tok.vocab["[CLS]"] and enc.ids[-1] == tok.vocab["[SEP]"]
    with pytest.raises(ValueError):
        WordPiece(["[UNK]", "[CLS]"])  # no [SEP]
    with pytest.raises(ValueError):
        WordPiece(["[UNK]", "[CLS]", "[SEP]", "a", "a"])


def test_matches_hugging_face_tokenizers_if_installed():
    tokenizers = pytest.importorskip("tokenizers")  # not a project dependency: dev cross-check only
    hf = tokenizers.BertWordPieceTokenizer(os.path.join(GOLDEN, "tokenizer_vocab.txt"), lowercase=True,
                                           strip_accents=True, clean_text=True, handle_chinese_chars=True)
    hf.enable_truncation(128)
    cases = json.load(open(os.path.join(GOLDEN, "tokenizer_cases.json"), encoding="utf-8"))["cases"]
    for c in cases:
        assert hf.encode(c["text"]).ids == c["ids_128"], c["text"]
