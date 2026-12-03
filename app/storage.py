"""Software repository storage: S3 (real) or a local folder (demo mode).

Expected layout (relative to the bucket prefix):

    <category>/<package>/<version>/install.yaml
    <category>/<package>/<version>/<installer files...>

e.g. 3D/Blender/4.2.3/install.yaml, 2D/Nuke/15.1v3/Nuke15.1v3-linux-x86_64.run

Folders whose name starts with "_" (such as _swdeploy/) are reserved for the
tool and hidden from the catalog.
"""
from __future__ import annotations

import os
import shutil
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import BinaryIO, Iterable

from . import aws
from .settings import settings

MANIFEST_NAMES = ("install.yaml", "install.yml", "manifest.yaml", "manifest.yml")
RESERVED_PREFIX = "_swdeploy/"


class StorageError(Exception):
    pass


@dataclass
class Obj:
    key: str          # relative to the repository root, "/"-separated
    size: int
    modified: str
    is_folder: bool = False


def clean_key(key: str, allow_folder: bool = False) -> str:
    """Normalise a relative key and refuse anything that escapes the root."""
    key = (key or "").replace("\\", "/").strip()
    trailing = key.endswith("/")
    parts = [p for p in key.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        raise StorageError(f"Invalid path: {key!r}")
    out = "/".join(parts)
    return out + "/" if (trailing and allow_folder) else out


class LocalStorage:
    def __init__(self, root: str):
        self.root = Path(root).expanduser().resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        p = (self.root / key).resolve()
        if p != self.root and self.root not in p.parents:
            raise StorageError("Path escapes repository root")
        return p

    def list_all(self) -> list[Obj]:
        out: list[Obj] = []
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            rel_dir = Path(dirpath).relative_to(self.root).as_posix()
            if rel_dir != "." and not filenames and not dirnames:
                out.append(Obj(rel_dir + "/", 0, "", True))
            for name in sorted(filenames):
                if name.startswith("."):
                    continue
                full = Path(dirpath) / name
                st = full.stat()
                rel = full.relative_to(self.root).as_posix()
                out.append(Obj(rel, st.st_size, datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat()))
        return out

    def read_bytes(self, key: str) -> bytes:
        p = self._path(key)
        if not p.is_file():
            raise StorageError(f"Not found: {key}")
        return p.read_bytes()

    def write(self, key: str, data: bytes | BinaryIO) -> None:
        p = self._path(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(data, (bytes, bytearray)):
            p.write_bytes(data)
        else:
            with p.open("wb") as fh:
                shutil.copyfileobj(data, fh, length=8 * 1024 * 1024)

    def delete(self, key: str) -> None:
        p = self._path(key.rstrip("/"))
        if p.is_dir():
            shutil.rmtree(p)
        elif p.exists():
            p.unlink()

    def make_folder(self, key: str) -> None:
        self._path(key.rstrip("/")).mkdir(parents=True, exist_ok=True)

    def presign(self, key: str, seconds: int) -> str:
        # Demo mode: deployments are simulated, so a file:// URL is enough.
        return self._path(key).as_uri()

    def location(self) -> str:
        return str(self.root)


class S3Storage:
    def __init__(self, bucket: str, prefix: str):
        if not bucket:
            raise StorageError("No S3 bucket configured. Set it on the Settings page.")
        self.bucket = bucket
        prefix = prefix.strip("/")
        self.prefix = prefix + "/" if prefix else ""
        self.s3 = aws.client("s3")

    def _full(self, key: str) -> str:
        return self.prefix + key

    def list_all(self) -> list[Obj]:
        out: list[Obj] = []
        paginator = self.s3.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=self.bucket, Prefix=self.prefix):
            for item in page.get("Contents", []):
                rel = item["Key"][len(self.prefix):]
                if not rel:
                    continue
                out.append(Obj(rel, item["Size"], item["LastModified"].isoformat(), rel.endswith("/")))
        return out

    def read_bytes(self, key: str) -> bytes:
        try:
            return self.s3.get_object(Bucket=self.bucket, Key=self._full(key))["Body"].read()
        except self.s3.exceptions.NoSuchKey as exc:
            raise StorageError(f"Not found: {key}") from exc

    def write(self, key: str, data: bytes | BinaryIO) -> None:
        if isinstance(data, (bytes, bytearray)):
            self.s3.put_object(Bucket=self.bucket, Key=self._full(key), Body=data)
        else:
            # upload_fileobj does multipart uploads for large installers.
            self.s3.upload_fileobj(data, self.bucket, self._full(key))

    def delete(self, key: str) -> None:
        if key.endswith("/"):
            keys = [o.key for o in self.list_all() if o.key.startswith(key)]
            for i in range(0, len(keys), 1000):
                self.s3.delete_objects(
                    Bucket=self.bucket,
                    Delete={"Objects": [{"Key": self._full(k)} for k in keys[i:i + 1000]]},
                )
        else:
            self.s3.delete_object(Bucket=self.bucket, Key=self._full(key))

    def make_folder(self, key: str) -> None:
        self.s3.put_object(Bucket=self.bucket, Key=self._full(key.rstrip("/") + "/"), Body=b"")

    def presign(self, key: str, seconds: int) -> str:
        return self.s3.generate_presigned_url(
            "get_object", Params={"Bucket": self.bucket, "Key": self._full(key)}, ExpiresIn=seconds
        )

    def location(self) -> str:
        return f"s3://{self.bucket}/{self.prefix}"


def get_storage() -> LocalStorage | S3Storage:
    if settings.mode == "local":
        return LocalStorage(settings.local_repo)
    return S3Storage(settings.s3_bucket, settings.s3_prefix)


# ---------------------------------------------------------------- catalog --

def find_manifest(files: Iterable[str]) -> str | None:
    names = list(files)
    for wanted in MANIFEST_NAMES:
        if wanted in names:
            return wanted
    yamls = [n for n in names if n.lower().endswith((".yaml", ".yml"))]
    return yamls[0] if len(yamls) == 1 else (yamls[0] if yamls else None)


def build_tree(objects: list[Obj]) -> dict:
    """Group objects into categories -> packages -> versions -> files.

    A file directly inside <category>/<package>/ (no version folder) is placed
    in a version called "" so un-versioned packages still work.
    """
    tree: dict = {}
    for o in objects:
        if o.key.startswith("_") or "/_" in o.key:
            continue
        parts = PurePosixPath(o.key.rstrip("/")).parts
        if o.is_folder:
            # Folder markers let empty categories/packages/versions show up.
            node = tree
            for depth, part in enumerate(parts[:3]):
                node = node.setdefault(part, {}) if depth < 2 else node.setdefault(part, [])
            continue
        if len(parts) < 3:
            continue  # loose files at category/package level without a folder
        category, package = parts[0], parts[1]
        if len(parts) == 3:
            version, rel = "", parts[2]
        else:
            version, rel = parts[2], "/".join(parts[3:])
        files = tree.setdefault(category, {}).setdefault(package, {}).setdefault(version, [])
        files.append({"name": rel, "key": o.key, "size": o.size, "modified": o.modified})
    return tree
