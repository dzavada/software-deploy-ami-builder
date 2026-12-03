"""Runtime settings.

Values come from environment variables (or a .env file) at startup and can be
changed at runtime from the Settings page. Non-secret settings are persisted to
data/settings.json. AI API keys entered in the UI are kept in memory only and
are never written to disk.
"""
from __future__ import annotations

import json
import os
import threading
from dataclasses import asdict, dataclass, field
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
SETTINGS_FILE = DATA_DIR / "settings.json"


def _load_dotenv() -> None:
    env_file = ROOT_DIR / ".env"
    if not env_file.exists():
        return
    for raw in env_file.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_dotenv()


@dataclass
class Settings:
    # "aws" talks to real S3/EC2/SSM. "local" uses a folder on disk as the
    # repository and simulates deployments, for trying the UI without AWS.
    mode: str = os.environ.get("SWDEPLOY_MODE", "local")
    aws_region: str = os.environ.get("AWS_REGION", os.environ.get("AWS_DEFAULT_REGION", "us-east-1"))
    aws_profile: str = os.environ.get("AWS_PROFILE", "")
    s3_bucket: str = os.environ.get("SWDEPLOY_BUCKET", "")
    s3_prefix: str = os.environ.get("SWDEPLOY_PREFIX", "")
    local_repo: str = os.environ.get("SWDEPLOY_LOCAL_REPO", str(ROOT_DIR / "sample_repo"))
    presign_hours: int = int(os.environ.get("SWDEPLOY_PRESIGN_HOURS", "6"))

    # Defaults pre-filled in the deploy form.
    default_instance_type: str = os.environ.get("SWDEPLOY_INSTANCE_TYPE", "m6i.xlarge")
    default_instance_profile: str = os.environ.get("SWDEPLOY_INSTANCE_PROFILE", "")
    default_subnet_id: str = os.environ.get("SWDEPLOY_SUBNET_ID", "")
    default_security_group_ids: str = os.environ.get("SWDEPLOY_SECURITY_GROUP_IDS", "")

    # AI model defaults (editable per request in the UI).
    claude_model: str = os.environ.get("SWDEPLOY_CLAUDE_MODEL", "claude-opus-5-5")
    openai_model: str = os.environ.get("SWDEPLOY_OPENAI_MODEL", "gpt-5")
    gemini_model: str = os.environ.get("SWDEPLOY_GEMINI_MODEL", "gemini-2.5-pro")
    # Amazon Bedrock uses the AWS credentials, no API key. Region may differ
    # from the deployment region (blank = same as aws_region).
    bedrock_region: str = os.environ.get("SWDEPLOY_BEDROCK_REGION", "")
    bedrock_model: str = os.environ.get("SWDEPLOY_BEDROCK_MODEL", "")
    ai_provider: str = os.environ.get("SWDEPLOY_AI_PROVIDER", "")   # default AI assistant

    # In-memory only; see module docstring.
    ai_keys: dict = field(default_factory=dict, repr=False)

    PERSISTED = (
        "mode", "aws_region", "aws_profile", "s3_bucket", "s3_prefix", "local_repo",
        "presign_hours", "default_instance_type", "default_instance_profile",
        "default_subnet_id", "default_security_group_ids",
        "claude_model", "openai_model", "gemini_model", "bedrock_region", "bedrock_model",
        "ai_provider",
    )

    def ai_key(self, provider: str) -> str:
        env_name = {
            "claude": "ANTHROPIC_API_KEY",
            "openai": "OPENAI_API_KEY",
            "gemini": "GEMINI_API_KEY",
        }[provider]
        if self.ai_keys.get(provider):
            return self.ai_keys[provider]
        value = os.environ.get(env_name, "")
        if not value and provider == "gemini":
            value = os.environ.get("GOOGLE_API_KEY", "")
        return value

    def public(self) -> dict:
        data = {k: getattr(self, k) for k in self.PERSISTED}
        data["ai_configured"] = {p: bool(self.ai_key(p)) for p in ("claude", "openai", "gemini")}
        from .explorer import credentials_available  # lazy: avoids a circular import
        data["ai_configured"]["bedrock"] = credentials_available()
        return data


_lock = threading.Lock()
settings = Settings()


def _load_persisted() -> None:
    if SETTINGS_FILE.exists():
        try:
            saved = json.loads(SETTINGS_FILE.read_text())
        except json.JSONDecodeError:
            return
        for key in Settings.PERSISTED:
            if key in saved:
                setattr(settings, key, saved[key])


def update_settings(changes: dict) -> Settings:
    with _lock:
        for key, value in changes.items():
            if key in Settings.PERSISTED:
                if key == "presign_hours":
                    value = max(1, min(int(value), 168))
                setattr(settings, key, value)
        for provider in ("claude", "openai", "gemini"):
            key_field = f"{provider}_api_key"
            if key_field in changes and changes[key_field] is not None:
                if changes[key_field]:
                    settings.ai_keys[provider] = changes[key_field]
                else:
                    settings.ai_keys.pop(provider, None)
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        SETTINGS_FILE.write_text(json.dumps({k: getattr(settings, k) for k in Settings.PERSISTED}, indent=2))
    return settings


_load_persisted()
