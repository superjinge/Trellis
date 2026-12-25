#!/usr/bin/env python3
"""
Get Session Context for AI Agent.

Usage:
    python3 get_context.py                                          Output context in text format
    python3 get_context.py --json                                   Output context in JSON format
    python3 get_context.py --mode phase [--step <X.Y>] [--workflow <id>] [--platform <p>]
    python3 get_context.py --mode continuation [--workflow <id>] [--platform <p>]
"""

from __future__ import annotations

from common.git_context import main


if __name__ == "__main__":
    main()
