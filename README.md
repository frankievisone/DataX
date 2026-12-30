# DataX

A fully offline desktop app that searches about 175 million people and 19 million
businesses by trait, and exports lists. It runs from one encrypted SanDisk Extreme drive on
Windows, macOS and Linux, with no install and no network.

- **HANDOFF.md**: start here. Setting up on your own computer, what's done, what's left.
- **CLAUDE.md**: the hard rules, current status and decisions. Claude Code reads it first.
- **SPEC.md**: the full build spec.
- **docs/DATA-DAY.md**: the one-page card for building the drive from the real data.
- **docs/LOCAL-HANDOFF-PROMPT.md**: one prompt to paste into Claude Code on your own computer,
  from a fresh clone to a drive ready for the real data.

## On your own computer

Install Python 3.12+, Rust 1.97.0, Node 22 (`app/ui/.nvmrc`) and git (HANDOFF.md section 4
has the per-OS extras), then:

```bash
git clone https://github.com/frankievisone/DataX.git datax && cd datax
python -m venv .venv
. .venv/bin/activate              # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python scripts/verify_all.py --quick   # Python, UI and Rust core: a few minutes
python scripts/verify_all.py           # everything; the first run compiles DuckDB (15-20 min)
```

`verify_all.py` ends with **Everything passed.** Before the real data, run
`python scripts/setup_computer.py` on the build machine, then docs/DATA-DAY.md.

Try the interface in a browser with made-up data: `cd app/ui && npm run dev`, open
http://localhost:1420, passphrase `demo`.

No real data belongs in this repository. Everything here runs on generated fake data.
