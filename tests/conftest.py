import os
import sys
from pathlib import Path

# Repo root (two levels up from this file) — makes `from servers import ...`
# work no matter where the repo is checked out.
ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def pytest_configure(config):
    import servers.long_term_memory as ltm

    print(f"LTPM test session — Memgraph at {ltm.MEMGRAPH_URI}")
