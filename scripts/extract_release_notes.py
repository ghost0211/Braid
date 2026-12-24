#!/usr/bin/env python3
"""Extract release notes for a Braid release tag for both latest.json and GitHub Release.

Resolution priority:
1. Curated section `## <tag>` or `## <semver>` in root `CHANGELOG.md`.
2. Matching release bullet block in `docs/STATUS.md`.
3. Non-release git commit subjects since the previous `v*` tag.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

HEADING_RE = re.compile(r"^##\s+(.+?)\s*$")
BUMP_COMMIT_RE = re.compile(r"^chore\(release\):\s*bump version\b", re.IGNORECASE)


def normalize_version_token(raw: str) -> str:
    token = raw.strip().strip("`[]()")
    if token.lower().startswith("v"):
        token = token[1:]
    return token


def extract_from_changelog(path: Path, tag: str) -> str | None:
    if not path.is_file():
        return None
    target = normalize_version_token(tag)
    lines = path.read_text(encoding="utf-8").splitlines()
    collecting = False
    collected: list[str] = []
    for line in lines:
        match = HEADING_RE.match(line)
        if match:
            if collecting:
                break
            heading = match.group(1).strip()
            first_token = heading.split()[0] if heading else ""
            if normalize_version_token(first_token) == target:
                collecting = True
            continue
        if collecting:
            collected.append(line)
    body = "\n".join(collected).strip()
    return body or None


def extract_from_status(path: Path, tag: str) -> str | None:
    if not path.is_file():
        return None
    target = normalize_version_token(tag)
    lines = path.read_text(encoding="utf-8").splitlines()
    marker_re = re.compile(rf"^`?v?{re.escape(target)}`?\s*(?:已发布|摘要)")
    collecting = False
    collected: list[str] = []
    for line in lines:
        stripped = line.strip()
        if not collecting:
            if marker_re.match(stripped):
                collecting = True
            continue
        if stripped.startswith("## ") or re.match(r"^`v\d+\.\d+\.\d+", stripped):
            break
        if stripped.startswith("- "):
            collected.append(stripped)
        elif collected and stripped == "":
            break
    body = "\n".join(collected).strip()
    return body or None


def extract_from_git_log(repo_root: Path, tag: str) -> str | None:
    try:
        tags_proc = subprocess.run(
            ["git", "tag", "--list", "v*", "--sort=-v:refname"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return None

    target_norm = normalize_version_token(tag)
    prev_tag: str | None = None
    for candidate in tags_proc.stdout.splitlines():
        cand = candidate.strip()
        if not cand or normalize_version_token(cand) == target_norm:
            continue
        prev_tag = cand
        break

    rev_range = f"{prev_tag}..HEAD" if prev_tag else "HEAD~20..HEAD"
    try:
        log_proc = subprocess.run(
            ["git", "log", rev_range, "--no-merges", "--pretty=format:%s"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return None

    items: list[str] = []
    for subject in log_proc.stdout.splitlines():
        cleaned = subject.strip()
        if not cleaned or BUMP_COMMIT_RE.match(cleaned):
            continue
        items.append(f"- {cleaned}")
        if len(items) >= 20:
            break
    return "\n".join(items) if items else None


def truncate_notes(body: str, max_chars: int) -> str:
    if max_chars <= 0 or len(body) <= max_chars:
        return body
    cut = body[:max_chars].rstrip()
    last_nl = cut.rfind("\n")
    if last_nl > max_chars // 2:
        cut = cut[:last_nl].rstrip()
    return f"{cut}\n…"


def extract_release_notes(repo_root: Path, tag: str, max_chars: int = 2400) -> str:
    body = (
        extract_from_changelog(repo_root / "CHANGELOG.md", tag)
        or extract_from_status(repo_root / "docs" / "STATUS.md", tag)
        or extract_from_git_log(repo_root, tag)
    )
    if not body:
        return ""
    return truncate_notes(body, max_chars)


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract Braid release notes for a tag.")
    parser.add_argument("--tag", required=True, help="Release tag, e.g. v0.8.2")
    parser.add_argument(
        "--repo-root",
        default=".",
        help="Repository root directory (defaults to current working directory)",
    )
    parser.add_argument(
        "--max-chars",
        type=int,
        default=2400,
        help="Maximum character length (0 disables truncation)",
    )
    args = parser.parse_args()
    notes = extract_release_notes(Path(args.repo_root), args.tag, args.max_chars)
    if notes:
        sys.stdout.write(notes + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
