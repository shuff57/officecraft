#!/usr/bin/env python3
"""Install the pinned MailCraft browser release into Trunk's staging directory."""

import hashlib
import io
import os
from pathlib import Path
import urllib.request
from zipfile import ZipFile

VERSION = "0.15.0"
ARCHIVE = f"mailcraft-web-{VERSION}"
SHA256 = "9c9cf9940700af68183d69ea148b5c2e56279d53d2bdb82608271dcb73f80f84"


def main() -> None:
    url = f"https://github.com/UCSLabs/mailcraft/releases/download/v{VERSION}/{ARCHIVE}.zip"
    with urllib.request.urlopen(url, timeout=60) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise SystemExit("MailCraft browser release checksum did not match")

    target = Path(os.environ["TRUNK_STAGING_DIR"]) / "mailcraft"
    with ZipFile(io.BytesIO(data)) as archive:
        for member in archive.infolist():
            if member.is_dir():
                continue
            path = Path(member.filename).relative_to(ARCHIVE)
            if ".." in path.parts or path.is_absolute():
                raise SystemExit(f"Invalid MailCraft archive path {member.filename}")
            if path.name in {".htaccess", "_headers"}:
                continue  # OfficeCraft configures the static host.
            dest = target / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(archive.read(member))


if __name__ == "__main__":
    main()
