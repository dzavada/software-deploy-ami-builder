"""boto3 session helper that follows the current settings."""
from __future__ import annotations

import boto3

from .settings import settings


def session() -> boto3.Session:
    kwargs = {"region_name": settings.aws_region}
    if settings.aws_profile:
        kwargs["profile_name"] = settings.aws_profile
    return boto3.Session(**kwargs)


def client(service: str):
    return session().client(service)
