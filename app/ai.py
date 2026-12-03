"""AI assistant for writing install.yaml manifests (Claude, OpenAI or Gemini)."""
from __future__ import annotations

import re

from . import manifest
from .settings import settings

SYSTEM_PROMPT = """\
You write install manifests (install.yaml) for a software deployment tool used by a VFX studio.
The tool copies the files in a package's S3 folder onto an EC2 instance (into $PKG_DIR), then runs
the manifest's steps as root (bash on Linux, PowerShell on Windows) through AWS SSM Run Command.
Afterwards the instance may be turned into an AMI, so installs must be fully unattended and non-interactive.

Manifest schema (YAML):
  name: string                    # required, e.g. Nuke
  version: string                 # required, quote it, e.g. "15.1v3"
  category: string                # e.g. 2D, 3D, plugins
  vendor: string
  description: string
  platform: linux | windows       # default linux
  files: [filename, ...]          # optional; files in the folder to download (default: all non-YAML files)
  options:                        # operator-editable values, referenced as {{key}} anywhere in steps/env/path/verify
    - key: install_dir            # letters, digits, underscore
      label: Install directory
      default: /opt/nuke/15.1v3
      description: optional help text
  depends_on: [category/package/version, ...]   # optional install ordering
  pre_install: [command, ...]     # e.g. OS packages (dnf/yum/apt) the software needs
  install: [command, ...]         # required
  post_install: [command, ...]
  environment: {NAME: value}      # persisted system-wide (/etc/profile.d or Machine env)
  path: [dir, ...]                # prepended to PATH system-wide
  verify: command                 # non-zero exit fails the install
  timeout_minutes: number         # default 30
Built-in placeholders: {{name}}, {{version}}, {{PKG_DIR}}. $PKG_DIR is also an environment variable in the script.
Linux scripts run with `set -eo pipefail`; each list item is one shell command (multi-line strings are fine).
Windows steps are PowerShell; native installers should be run with Start-Process -Wait and silent flags.

Rules:
- Use the vendor's documented silent/unattended install flags (e.g. Nuke .run: --accept-foundry-eula --prefix=DIR;
  Maya Linux: RPMs via dnf; Blender: extract the tar.xz). Mention licence acceptance flags explicitly.
- Foundry Nuke on Linux: the downloaded Nuke<ver>-linux-x86_64.tgz contains ONE file, Nuke<ver>-linux-x86_64.run,
  with no top-level folder. Extract it to a staging folder WITHOUT --strip-components, then run the .run with
  --accept-foundry-eula --prefix=<root>. It installs to <root>/Nuke<ver> (e.g. /opt/Nuke16.0v1) and the program
  is <root>/Nuke<ver>/Nuke<major.minor> (e.g. Nuke16.0). The licence server goes in foundry_LICENSE.
- Only use tar --strip-components when the archive is known to have a single top-level folder: on an archive
  without one it extracts nothing and still exits 0.
- verify must check the exact program path that the install creates (e.g. test -x <dir>/Nuke16.0), not a
  loose `find` that can match the wrong file.
- Prefer RHEL/Rocky-family Linux (dnf) unless told otherwise; VFX studios commonly use Rocky Linux.
- Licence servers (RLM, Autodesk) belong in `environment` behind an option such as license_server.
- Reference installer files by the exact filenames provided. Never invent download URLs for licensed software.
- Respond with ONLY the complete YAML document. No markdown fences and no prose outside YAML comments.
"""


WINDOWS_RULES = r"""
Windows packages (platform: windows) MUST:
- set `platform: windows` and use only PowerShell (no bash, dnf, yum, chmod, tar, /opt or /usr paths).
- BACKSLASHES IN YAML: inside a YAML double-quoted string a backslash starts an escape sequence, so every
  backslash in a Windows path MUST be written TWICE:  default: "C:\\Program Files\\Foundry\\Nuke15.1v3"
  A single backslash in double quotes is a bug: "C:\temp" turns into a TAB character and "C:\Program" is a
  YAML syntax error. Use double-quoted values with doubled backslashes for option defaults, environment
  values and path entries.
- Write PowerShell steps as YAML block scalars (`- |`). Inside a block scalar backslashes are literal, so use
  single backslashes there, and refer to folders through {{install_dir}} and $env:PKG_DIR.
- Run installers with Start-Process -Wait -PassThru and throw on a bad exit code, for example:
    install:
      - |
        $p = Start-Process msiexec.exe -ArgumentList '/i', "$env:PKG_DIR\setup.msi", '/qn', '/norestart', '/l*v', "$env:PKG_DIR\setup.log" -Wait -PassThru
        if ($p.ExitCode -notin 0, 3010) { throw "msiexec exit $($p.ExitCode)" }
- Install under an install_dir option, e.g. default: "C:\\Program Files\\<Vendor>\\<Product>"; use Expand-Archive for .zip.
- Put licence settings in `environment` (Machine environment variables) and program folders in `path`.
- verify must FAIL when the install is missing (Test-Path alone does not fail), for example:
    verify: |
      if (-not (Test-Path "{{install_dir}}\program.exe")) { throw "program.exe not found" }
"""

SYSTEM_PROMPT = SYSTEM_PROMPT + WINDOWS_RULES


class AIError(Exception):
    pass


PROVIDERS = ("claude", "openai", "gemini", "bedrock")


def default_model(provider: str) -> str:
    return {"claude": settings.claude_model, "openai": settings.openai_model,
            "gemini": settings.gemini_model, "bedrock": settings.bedrock_model}[provider]


PLATFORM_INSTRUCTIONS = {
    "windows": r"""Target platform: WINDOWS. Write a Windows manifest: the YAML MUST contain `platform: windows`, the
steps MUST be PowerShell only (no bash/dnf/tar/chmod, no /opt or /usr paths), with Windows paths and Windows
silent-install flags. Windows paths in YAML double-quoted values need TWO backslashes ("C:\\Program Files\\...").
If the current YAML is a Linux manifest, convert it completely to Windows.""",
    "linux": """Target platform: LINUX (Rocky/RHEL family). Write a Linux manifest: the YAML MUST contain
`platform: linux`, bash steps and Linux paths (/opt/...). If the current YAML is a Windows manifest, convert it
completely to Linux.""",
}


def build_user_prompt(prompt: str, current_yaml: str, files: list[str], package_path: str,
                      platform: str = "") -> str:
    parts = []
    if platform in PLATFORM_INSTRUCTIONS:
        parts.append(PLATFORM_INSTRUCTIONS[platform])
    if package_path:
        parts.append(f"Package folder: {package_path}")
    if files:
        parts.append("Files in the folder:\n" + "\n".join(f"- {f}" for f in files))
    if current_yaml.strip():
        parts.append("Current install.yaml:\n" + current_yaml)
    parts.append("Request:\n" + (prompt.strip() or "Write a complete install.yaml for this package."))
    return "\n\n".join(parts)


def strip_fences(text: str) -> str:
    text = text.strip()
    m = re.search(r"```(?:ya?ml)?[ \t]*\n(.*?)```", text, re.DOTALL)
    if m:
        return m.group(1).strip() + "\n"
    return manifest.strip_fences(text).strip() + "\n"   # also handles a missing closing fence


def generate(provider: str, model: str, prompt: str, current_yaml: str = "",
             files: list[str] | None = None, package_path: str = "", platform: str = "") -> dict:
    if provider not in PROVIDERS:
        raise AIError(f"Unknown provider {provider!r}.")
    if provider == "bedrock":
        key = ""
    else:
        key = settings.ai_key(provider)
        if not key:
            raise AIError(f"No API key configured for {provider}. Add one on the Settings page or in .env.")
    model = model or default_model(provider)
    if not model:
        raise AIError("Choose a model.")
    user = build_user_prompt(prompt, current_yaml, files or [], package_path, platform)
    text, note = {"claude": _claude, "openai": _openai, "gemini": _gemini,
                  "bedrock": _bedrock}[provider](key, model, user)
    return {"yaml": strip_fences(text), "model": model, "provider": provider, "note": note, "platform": platform}


def _claude(key: str, model: str, user: str) -> tuple[str, str]:
    import anthropic

    client = anthropic.Anthropic(api_key=key)
    kwargs = dict(
        model=model,
        max_tokens=16000,
        system=SYSTEM_PROMPT,
        messages=[{"role": "user", "content": user}],
    )
    try:
        if model == "claude-opus-5-5":
            # Opus 5.5: effort defaults to medium; set it explicitly. Server-side
            # fallback re-runs a declined request on another model automatically.
            response = client.beta.messages.create(
                **kwargs,
                output_config={"effort": "medium"},
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
            )
        else:
            response = client.messages.create(**kwargs)
    except anthropic.AuthenticationError as exc:
        raise AIError("Claude rejected the API key.") from exc
    except anthropic.RateLimitError as exc:
        raise AIError("Claude rate limit reached; try again shortly.") from exc
    except anthropic.APIStatusError as exc:
        raise AIError(f"Claude API error {exc.status_code}: {exc.message}") from exc
    except anthropic.APIConnectionError as exc:
        raise AIError("Could not reach the Claude API.") from exc

    if response.stop_reason == "refusal":
        raise AIError("Claude declined this request.")
    text = "".join(b.text for b in response.content if b.type == "text")
    note = "Output hit the token limit and may be cut off." if response.stop_reason == "max_tokens" else ""
    if getattr(response, "model", model) != model:
        note = (note + f" Served by fallback model {response.model}.").strip()
    return text, note


def _openai(key: str, model: str, user: str) -> tuple[str, str]:
    import openai

    client = openai.OpenAI(api_key=key)
    try:
        resp = client.responses.create(model=model, instructions=SYSTEM_PROMPT, input=user)
    except openai.AuthenticationError as exc:
        raise AIError("OpenAI rejected the API key.") from exc
    except openai.APIStatusError as exc:
        raise AIError(f"OpenAI API error {exc.status_code}: {exc.message}") from exc
    except openai.APIConnectionError as exc:
        raise AIError("Could not reach the OpenAI API.") from exc
    return resp.output_text, ""


def _gemini(key: str, model: str, user: str) -> tuple[str, str]:
    from google import genai
    from google.genai import errors, types

    client = genai.Client(api_key=key)
    try:
        resp = client.models.generate_content(
            model=model,
            contents=user,
            config=types.GenerateContentConfig(system_instruction=SYSTEM_PROMPT),
        )
    except errors.APIError as exc:
        raise AIError(f"Gemini API error {getattr(exc, 'code', '')}: {getattr(exc, 'message', exc)}") from exc
    if not resp.text:
        raise AIError("Gemini returned no text (the response may have been blocked).")
    return resp.text, ""


def _bedrock(_key: str, model: str, user: str) -> tuple[str, str]:
    """Amazon Bedrock through the Converse API, which works across the text
    models Bedrock offers (Anthropic, Amazon Nova, Meta, Mistral, ...)."""
    from botocore.exceptions import BotoCoreError, ClientError

    from .explorer import bedrock_client

    client = bedrock_client("bedrock-runtime")
    request = dict(
        modelId=model,
        system=[{"text": SYSTEM_PROMPT}],
        messages=[{"role": "user", "content": [{"text": user}]}],
        inferenceConfig={"maxTokens": 8192},
    )
    try:
        try:
            resp = client.converse(**request)
        except ClientError as exc:
            # Some models cap output below 8192 tokens; retry with their default.
            if exc.response["Error"]["Code"] == "ValidationException" and "token" in str(exc).lower():
                request.pop("inferenceConfig")
                resp = client.converse(**request)
            else:
                raise
    except ClientError as exc:
        code, msg = exc.response["Error"]["Code"], exc.response["Error"]["Message"]
        if code == "AccessDeniedException":
            raise AIError(f"Bedrock access denied for {model}: {msg} "
                          "Enable the model under Bedrock > Model access, and allow bedrock:InvokeModel.") from exc
        if code == "ValidationException" and "on-demand" in msg.lower():
            raise AIError(f"{model} must be called through an inference profile. "
                          "Pick the matching 'inference profile' entry (e.g. us.<model>) in the list.") from exc
        raise AIError(f"Bedrock {code}: {msg}") from exc
    except BotoCoreError as exc:
        raise AIError(f"Bedrock: {exc}") from exc

    blocks = resp.get("output", {}).get("message", {}).get("content", [])
    text = "".join(b.get("text", "") for b in blocks)
    stop = resp.get("stopReason")
    if not text.strip():
        raise AIError(f"Bedrock returned no text (stop reason: {stop}).")
    note = "Output hit the token limit and may be cut off." if stop == "max_tokens" else ""
    if stop in ("guardrail_intervened", "content_filtered"):
        note = f"Response was filtered ({stop})."
    return text, note
