# Offline audience search

A fully offline tool that searches about 175 million people and 19 million businesses by
trait and exports CSV lists, running from one encrypted Samsung T7 drive.

- **SPEC.md**: the full build spec.
- **CLAUDE.md**: current status, decisions, and what to build next. Start here in Claude Code.
- **docs/raw-format.md**: the data format to request from the data engineers.

```bash
pip install -r requirements.txt
python -m pytest -q tests                  # engine + pipeline (41 tests)
cd core && cargo test                      # Rust core without DuckDB (10 tests)
cd app/ui && npm install && npm test       # UI (24 tests); npm run dev = browser preview
```

See CLAUDE.md for the full Rust test run against the answer key.

No real data belongs in this folder. Everything here runs on generated fake data.
