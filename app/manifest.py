"""install.yaml manifest: parsing, validation and install-script rendering.

See docs/MANIFEST.md for the full schema. Minimal example:

    name: Blender
    version: "4.2.3"
    platform: linux
    install:
      - mkdir -p {{install_dir}}
      - tar -xf "$PKG_DIR/blender-4.2.3-linux-x64.tar.xz" -C {{install_dir}} --strip-components=1
    options:
      - key: install_dir
        default: /opt/blender/4.2.3
    path: ["{{install_dir}}"]
    verify: "{{install_dir}}/blender --version"
"""
from __future__ import annotations

import hashlib
import re
import shlex
from typing import Callable

import yaml

# {{key}}; {{options.key}} is accepted as an alias.
PLACEHOLDER = re.compile(r"\{\{\s*(?:options?\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}")
ANY_BRACES = re.compile(r"\{\{[^{}\n]*\}\}")
KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ENV_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
STEP_FIELDS = ("pre_install", "install", "post_install")
KNOWN_FIELDS = {
    "name", "version", "category", "vendor", "description", "platform", "files",
    "options", "depends_on", "pre_install", "install", "post_install", "environment",
    "path", "verify", "reboot_required", "timeout_minutes", "notes", "homepage",
}
BUILTIN_VARS = {"name", "version", "PKG_DIR"}

TEMPLATE = """\
# Software deployment manifest. Docs: docs/MANIFEST.md
name: {name}
version: "{version}"
category: {category}
vendor: ""
description: ""
platform: linux            # linux | windows

# Files from this folder to download onto the instance (default: every
# non-YAML file in the folder). They land in $PKG_DIR.
# files:
#   - my-installer.run

# Values the operator can change in the Deploy screen. Use them as {{{{key}}}}.
options:
  - key: install_dir
    label: Install directory
    default: /opt/{slug}/{version}

pre_install: []

install:
  - mkdir -p {{{{install_dir}}}}
  - echo "Replace these steps with the real install commands"

post_install: []

# Written to /etc/profile.d (Linux) or machine environment (Windows).
environment: {{}}
path:
  - "{{{{install_dir}}}}"

verify: ""
timeout_minutes: 30
"""


class ManifestError(Exception):
    pass


TEMPLATE_WINDOWS = """\
# Software deployment manifest. Docs: docs/MANIFEST.md
# Windows package: every step runs in PowerShell on the instance (SSM
# AWS-RunPowerShellScript). Installers land in $env:PKG_DIR.
#
# BACKSLASHES: inside YAML "double quotes" write every backslash twice:
#   "C:\\Program Files\\Vendor"   (a single \ in double quotes is an escape: "C:\temp" = TAB)
# Inside "- |" blocks (the PowerShell steps below) backslashes are literal: use one.
name: {name}
version: "{version}"
category: {category}
vendor: ""
description: ""
platform: windows          # linux | windows

# files:
#   - setup.exe

# Values the operator can change in the Deploy screen. Use them as {{{{key}}}}.
options:
  - key: install_dir
    label: Install directory
    default: "C:\\\\Program Files\\\\{name}\\\\{version}"

pre_install: []

install:
  - New-Item -ItemType Directory -Force -Path "{{{{install_dir}}}}" | Out-Null
  # MSI example (fails the step on a non-zero exit code):
  # - |
  #   $p = Start-Process msiexec.exe -ArgumentList '/i', "$env:PKG_DIR\\setup.msi", '/qn', '/norestart' -Wait -PassThru
  #   if ($p.ExitCode -notin 0, 3010) {{ throw "msiexec exit $($p.ExitCode)" }}
  # EXE example:
  # - |
  #   $p = Start-Process "$env:PKG_DIR\\setup.exe" -ArgumentList '/S' -Wait -PassThru
  #   if ($p.ExitCode -ne 0) {{ throw "setup exit $($p.ExitCode)" }}
  - Write-Output "Replace these steps with the real install commands"

post_install: []

# Set as machine environment variables; path entries are added to the machine PATH.
environment: {{}}
path:
  - "{{{{install_dir}}}}"

verify: ""
timeout_minutes: 30
"""


def new_template(category: str, name: str, version: str, platform: str = "linux") -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "app"
    tpl = TEMPLATE_WINDOWS if platform == "windows" else TEMPLATE
    return tpl.format(name=name, version=version or "1.0", category=category, slug=slug)


_FENCE_OPEN = re.compile(r"\A\s*```[A-Za-z0-9_-]*[ \t]*\r?\n")
_FENCE_CLOSE = re.compile(r"\r?\n```[ \t]*\s*\Z")


def strip_fences(text: str) -> str:
    """Remove a Markdown code fence wrapped around a YAML document.

    AI answers often arrive as ```yaml ... ``` (sometimes without the closing
    fence). A fence makes the whole file invalid YAML, so it is dropped.
    """
    if not _FENCE_OPEN.match(text):
        return text
    text = _FENCE_OPEN.sub("", text, count=1)
    text = _FENCE_CLOSE.sub("\n", text, count=1)
    return text


def parse(text: str) -> dict:
    text = strip_fences(text)
    try:
        data = yaml.safe_load(text) if text.strip() else None
    except yaml.YAMLError as exc:
        hint = ""
        if "escape" in str(exc).lower():
            hint = (' Hint: inside YAML "double quotes" a backslash starts an escape. Write Windows paths with '
                    'two backslashes, e.g. "C:\\\\Program Files\\\\Vendor".')
        raise ManifestError(f"YAML syntax error: {exc}{hint}") from exc
    if not isinstance(data, dict):
        raise ManifestError("Manifest must be a YAML mapping (key: value pairs).")
    return data


def _steps(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value] if value.strip() else []
    if isinstance(value, list):
        return [str(v) for v in value if v is not None and str(v).strip()]
    raise ManifestError("Steps must be a list of commands or a text block.")


def _options(data: dict) -> list[dict]:
    opts = data.get("options") or []
    if isinstance(opts, dict):  # allow {key: default} shorthand
        opts = [{"key": k, "default": v} for k, v in opts.items()]
    out = []
    for o in opts:
        if isinstance(o, dict) and "key" in o:
            out.append(o)
    return out


WIN_EXT = (".exe", ".msi", ".msix", ".msp", ".ps1", ".bat", ".cmd")
LINUX_EXT = (".run", ".sh", ".rpm", ".deb", ".tar", ".tgz", ".tar.gz", ".tar.xz", ".txz", ".tar.bz2",
             ".tbz2", ".bin", ".appimage")
WIN_TOKENS = {"windows", "win", "win64", "win32", "win10", "win11", "msvc"}
LINUX_TOKENS = {"linux", "el7", "el8", "el9", "el10", "rocky", "rhel", "centos", "alma", "ubuntu", "debian"}
LINUX_HINTS = re.compile(r"(^|[\s;&|(])(dnf|yum|apt(-get)?|rpm|chmod|chown|tar|ln|mkdir -p|export|sudo|systemctl|ldconfig)\s|/opt/|/usr/|\$PKG_DIR/", re.M)
WIN_HINTS = re.compile(r"Start-Process|New-Item|msiexec|\$env:|Set-ItemProperty|Expand-Archive|\b[A-Z]:\\", re.I)


def set_platform(text: str, platform: str) -> str:
    """Make the manifest's `platform:` line say `platform` (insert it if missing), keeping everything else."""
    line = f"platform: {platform}"
    if re.search(r"^platform\s*:.*$", text, re.M):
        return re.sub(r"^platform\s*:.*$", line, text, count=1, flags=re.M)
    for key in ("category", "version", "name"):
        m = re.search(rf"^{key}\s*:.*$", text, re.M)
        if m:
            return text[:m.end()] + "\n" + line + text[m.end():]
    return line + "\n" + text


def single_backslash_values(text: str) -> list[str]:
    """Double-quoted YAML values where a backslash is used as an escape (\\t, \\P, ...) instead of \\\\.

    Those break Windows paths: "C:\\temp" is read as C:<TAB>emp.
    """
    bad = []
    try:
        for tok in yaml.scan(strip_fences(text)):
            if isinstance(tok, yaml.ScalarToken) and tok.style == '"':
                raw = tok.start_mark.buffer[tok.start_mark.pointer:tok.end_mark.pointer] if tok.start_mark.buffer else ""
                if any(m.group(1) not in '\\"' for m in re.finditer(r"\\(.)", raw)):
                    bad.append(raw)
    except yaml.YAMLError:
        pass
    return bad


def infer_platform(path: str = "", files: list[str] | None = None) -> tuple[str | None, str]:
    """Guess the OS a package folder is for, from its folder name and installer file types.

    Returns (platform or None, reason).
    """
    tokens = set(re.split(r"[/_.\-\s]+", (path or "").lower()))
    if tokens & WIN_TOKENS:
        return "windows", f"the folder name ({path})"
    if tokens & LINUX_TOKENS:
        return "linux", f"the folder name ({path})"
    installers = [f for f in (files or []) if not f.lower().endswith((".yaml", ".yml", ".md", ".txt"))]
    win = [f for f in installers if f.lower().endswith(WIN_EXT)]
    lin = [f for f in installers if f.lower().endswith(LINUX_EXT)]
    if win and not lin:
        return "windows", f"the installer files ({', '.join(win[:3])})"
    if lin and not win:
        return "linux", f"the installer files ({', '.join(lin[:3])})"
    return None, ""


def validate(data_or_text, folder_files: list[str] | None = None, path: str = "") -> dict:
    """Return {"ok", "errors", "warnings", "manifest"}; never raises.

    When the manifest has no `platform`, it is inferred from the folder name and
    installer types (e.g. 4.2.3-windows or setup.exe -> windows), so the package is
    treated, filtered and rendered as that OS.
    """
    errors: list[str] = []
    warnings: list[str] = []
    data: dict = {}
    try:
        data = parse(data_or_text) if isinstance(data_or_text, str) else dict(data_or_text)
    except ManifestError as exc:
        return {"ok": False, "errors": [str(exc)], "warnings": [], "manifest": None}
    if isinstance(data_or_text, str) and strip_fences(data_or_text) != data_or_text:
        warnings.append("The file is wrapped in a Markdown ``` fence; it is ignored, and saving removes it.")

    for req in ("name", "version"):
        if not data.get(req):
            errors.append(f"Missing required field '{req}'.")
    try:
        if not _steps(data.get("install")):
            errors.append("Missing 'install' steps.")
        for f in STEP_FIELDS:
            _steps(data.get(f))
    except ManifestError as exc:
        errors.append(str(exc))

    guess, why = infer_platform(path, folder_files)
    if not data.get("platform"):
        if guess == "windows":
            data["platform"] = "windows"
            warnings.append(f"No 'platform' set; treated as Windows because of {why}. "
                            "Add 'platform: windows' to make it explicit.")
    platform = str(data.get("platform", "linux")).lower()
    if platform not in ("linux", "windows"):
        errors.append("'platform' must be 'linux' or 'windows'.")
    elif guess and guess != platform and data.get("platform"):
        warnings.append(f"'platform: {platform}' but {why} look{'s' if 'folder' in why else ''} like "
                        f"{guess.title()}. Check that this is the right platform.")
    try:
        steps_text = "\n".join(s for f in STEP_FIELDS for s in _steps(data.get(f))) + "\n" + str(data.get("verify") or "")
    except ManifestError:
        steps_text = ""
    if platform == "windows" and isinstance(data_or_text, str):
        bad = single_backslash_values(data_or_text)
        if bad:
            warnings.append("Windows paths in YAML double quotes need TWO backslashes: "
                            f"{', '.join(bad[:3])}. A single backslash is an escape (\"C:\\temp\" becomes a TAB). "
                            'Write e.g. "C:\\\\Program Files\\\\Vendor".')
    if platform == "windows" and LINUX_HINTS.search(steps_text):
        warnings.append("This is a Windows package (PowerShell), but the steps contain Linux commands or paths "
                        "(dnf/yum/chmod/tar/'/opt/'…). They will fail on Windows.")
    if platform == "linux" and WIN_HINTS.search(steps_text):
        warnings.append("This is a Linux package (bash), but the steps contain PowerShell/Windows commands "
                        "(Start-Process/msiexec/$env:/C:\\…). Set 'platform: windows' if it is a Windows installer.")

    unknown = set(data) - KNOWN_FIELDS
    if unknown:
        warnings.append(f"Unknown field(s) ignored: {', '.join(sorted(unknown))}.")

    option_keys = set()
    raw_opts = data.get("options") or []
    if raw_opts and not isinstance(raw_opts, (list, dict)):
        errors.append("'options' must be a list.")
    for o in _options(data):
        if not KEY_RE.match(str(o["key"])):
            errors.append(f"Option key '{o['key']}' must be letters, digits and underscores.")
        option_keys.add(str(o["key"]))
    if isinstance(raw_opts, list) and any(not (isinstance(o, dict) and "key" in o) for o in raw_opts):
        errors.append("Every option needs a 'key'.")

    env = data.get("environment") or {}
    if not isinstance(env, dict):
        errors.append("'environment' must be a mapping of NAME: value.")
    else:
        for k in env:
            if not ENV_RE.match(str(k)):
                errors.append(f"Environment variable name '{k}' is invalid.")
    if data.get("path") is not None and not isinstance(data.get("path"), (list, str)):
        errors.append("'path' must be a list of directories.")

    try:
        int(data.get("timeout_minutes", 30))
    except (TypeError, ValueError):
        errors.append("'timeout_minutes' must be a number.")

    # Placeholders must refer to options or built-ins.
    text_blob = yaml.safe_dump(
        {k: data.get(k) for k in (*STEP_FIELDS, "environment", "path", "verify")}, default_flow_style=False
    )
    for ph in sorted(set(PLACEHOLDER.findall(text_blob))):
        if ph not in option_keys and ph not in BUILTIN_VARS:
            errors.append(f"Placeholder '{{{{{ph}}}}}' has no matching option.")
    for other in sorted(set(ANY_BRACES.findall(text_blob))):
        if not PLACEHOLDER.fullmatch(other):
            warnings.append(f"'{other}' is not a placeholder this tool understands, so it is left as written. "
                            "Use {{option_key}} for options.")

    if folder_files is not None:
        installers = [f for f in folder_files if not f.lower().endswith((".yaml", ".yml"))]
        listed = data.get("files")
        if listed:
            for f in listed:
                if f not in folder_files:
                    warnings.append(f"File '{f}' listed in 'files' is not in this folder yet.")
        elif not installers:
            warnings.append("No installer files in this folder yet (upload them or download from a URL in the steps).")

    deps = data.get("depends_on") or []
    if deps and not isinstance(deps, list):
        errors.append("'depends_on' must be a list of package paths (category/package/version).")

    return {"ok": not errors, "errors": errors, "warnings": warnings, "manifest": data if not errors else data}


def files_to_download(data: dict, folder_files: list[str]) -> list[str]:
    listed = data.get("files")
    if listed:
        return [f for f in listed if f in folder_files]
    return [f for f in folder_files if not f.lower().endswith((".yaml", ".yml"))]


def resolve_options(data: dict, overrides: dict | None) -> dict:
    values = {}
    for o in _options(data):
        key = str(o["key"])
        val = (overrides or {}).get(key, o.get("default", ""))
        if isinstance(val, bool):
            val = "true" if val else "false"
        val = "" if val is None else str(val)
        if "\n" in val or "\r" in val:
            raise ManifestError(f"Option '{key}' must be a single line.")
        values[key] = val
    return values


def _subst(text: str, values: dict) -> str:
    return PLACEHOLDER.sub(lambda m: values.get(m.group(1), m.group(0)), str(text))


def _slug(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", text).strip("_") or "pkg"


def render_script(
    data: dict,
    pkg_path: str,
    folder_files: list[str],
    option_values: dict | None,
    url_for: Callable[[str], str],
) -> tuple[str, str]:
    """Return (platform, script_text) for one package."""
    platform = str(data.get("platform", "linux")).lower()
    opts = resolve_options(data, option_values)
    slug = _slug(pkg_path)
    pkg_dir = (f"/opt/swdeploy/packages/{slug}" if platform == "linux"
               else f"C:\\swdeploy\\packages\\{slug}")
    values = {**opts, "name": str(data.get("name", "")), "version": str(data.get("version", "")),
              "PKG_DIR": pkg_dir}
    downloads = [(f, url_for(f)) for f in files_to_download(data, folder_files)]
    steps = {f: [_subst(s, values) for s in _steps(data.get(f))] for f in STEP_FIELDS}
    env = {str(k): _subst(v, values) for k, v in (data.get("environment") or {}).items()}
    paths = data.get("path") or []
    paths = [paths] if isinstance(paths, str) else paths
    paths = [_subst(p, values) for p in paths]
    verify = _subst(data.get("verify") or "", values).strip()
    title = f"{data.get('name')} {data.get('version')} ({pkg_path})"

    if platform == "windows":
        return platform, _render_powershell(title, slug, pkg_dir, downloads, steps, env, paths, verify)
    return platform, _render_bash(title, slug, pkg_dir, downloads, steps, env, paths, verify)


TAIL_BYTES = 20000   # SSM returns only ~24 KB of stdout; keep the end, where errors are


def _render_bash(title, slug, pkg_dir, downloads, steps, env, paths, verify) -> str:
    body = _render_bash_body(title, slug, pkg_dir, downloads, steps, env, paths, verify)
    q = shlex.quote
    log = f"/var/log/swdeploy/{slug}.log"
    eof = "SWDEPLOY_BODY_" + hashlib.sha1(body.encode()).hexdigest()[:12]
    return "\n".join([
        "#!/bin/bash",
        "# Full output goes to a log on the instance. Only stage markers are shown live,",
        "# then the end of the log, because SSM truncates long output after ~24 KB.",
        f"LOG={q(log)}",
        'mkdir -p /var/log/swdeploy',
        'BODY=$(mktemp /tmp/swdeploy-XXXXXX.sh)',
        f'cat > "$BODY" <<\'{eof}\'',
        body.rstrip("\n"),
        eof,
        'bash "$BODY" 2>&1 | tee "$LOG" | grep --line-buffered -E \'^(===|---) |swdeploy: \'',
        'rc=${PIPESTATUS[0]}',
        'rm -f "$BODY"',
        'size=$(wc -c < "$LOG" | tr -d " ")',
        f'if [ "$size" -gt {TAIL_BYTES} ]; then',
        f'  echo; echo "----- last {TAIL_BYTES // 1000} KB of $LOG ($size bytes; full log is on the instance) -----"',
        f'  tail -c {TAIL_BYTES} "$LOG"',
        'else',
        '  echo; echo "----- $LOG -----"; cat "$LOG"',
        'fi',
        'exit $rc',
    ]) + "\n"


def _render_bash_body(title, slug, pkg_dir, downloads, steps, env, paths, verify) -> str:
    q = shlex.quote
    out = [
        "#!/bin/bash",
        "set -Eeo pipefail",
        "trap 'rc=$?; echo \"swdeploy: FAILED with exit $rc at line $LINENO: $BASH_COMMAND\" >&2' ERR",
        f"echo {q('=== swdeploy: installing ' + title + ' ===')}",
        f"export PKG_DIR={q(pkg_dir)}",
        'mkdir -p "$PKG_DIR" && cd "$PKG_DIR"',
        'dl() { if command -v curl >/dev/null 2>&1; then curl -fSL --retry 5 --retry-delay 5 -s -o "$2" "$1"; '
        'else wget -q -O "$2" "$1"; fi; }',
        f"echo {q(f'--- downloading {len(downloads)} file(s)')}",
    ]
    for name, url in downloads:
        dest = f"{pkg_dir}/{name}"
        out.append(f"mkdir -p {q(dest.rsplit('/', 1)[0])}")
        out.append(f"echo {q('    ' + name)}")
        out.append(f"dl {q(url)} {q(dest)}")
        if name.endswith((".sh", ".run", ".bin")):
            out.append(f"chmod +x {q(dest)}")
    for phase in STEP_FIELDS:
        if steps[phase]:
            out.append(f"echo {q('--- ' + phase)}")
            out.extend(steps[phase])
    if env or paths:
        out.append("echo '--- environment'")
        profile = f"/etc/profile.d/swdeploy-{slug}.sh"
        out.append(f"cat > {q(profile)} <<'SWDEPLOY_EOF'")
        for k, v in env.items():
            out.append(f'export {k}="{_dq(v)}"')
        for p in paths:
            out.append(f'export PATH="{_dq(p)}:$PATH"')
        out.append("SWDEPLOY_EOF")
        out.append(f"chmod 644 {q(profile)}")
        out.append(f". {q(profile)}")
    if verify:
        out.append("echo '--- verify'")
        out.append(verify)
    out.append(f"echo {q('=== swdeploy: finished ' + title + ' ===')}")
    return "\n".join(out) + "\n"


def _dq(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("`", "\\`")


def _psq(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def _render_powershell(title, slug, pkg_dir, downloads, steps, env, paths, verify) -> str:
    check = ('if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) '
             '{ throw "Step failed with exit code $LASTEXITCODE" }')
    out = [
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
        f"Write-Output {_psq('=== swdeploy: installing ' + title + ' ===')}",
        f"$env:PKG_DIR = {_psq(pkg_dir)}",
        "New-Item -ItemType Directory -Force -Path $env:PKG_DIR | Out-Null",
        "Set-Location $env:PKG_DIR",
        f"Write-Output {_psq(f'--- downloading {len(downloads)} file(s)')}",
    ]
    for name, url in downloads:
        dest = pkg_dir + "\\" + name.replace("/", "\\")
        out.append(f"New-Item -ItemType Directory -Force -Path (Split-Path {_psq(dest)}) | Out-Null")
        out.append(f"Write-Output {_psq('    ' + name)}")
        out.append(f"Invoke-WebRequest -UseBasicParsing -Uri {_psq(url)} -OutFile {_psq(dest)}")
    for phase in STEP_FIELDS:
        if steps[phase]:
            out.append(f"Write-Output {_psq('--- ' + phase)}")
            for s in steps[phase]:
                out.append("$global:LASTEXITCODE = 0")
                out.append(s)
                out.append(check)
    if env or paths:
        out.append("Write-Output '--- environment'")
        for k, v in env.items():
            out.append(f"[Environment]::SetEnvironmentVariable({_psq(k)}, {_psq(v)}, 'Machine')")
            out.append(f"$env:{k} = {_psq(v)}")
        for p in paths:
            out.append(
                "$mp = [Environment]::GetEnvironmentVariable('Path','Machine'); "
                f"if (($mp -split ';') -notcontains {_psq(p)}) "
                f"{{ [Environment]::SetEnvironmentVariable('Path', ({_psq(p)} + ';' + $mp), 'Machine') }}; "
                f"$env:Path = {_psq(p)} + ';' + $env:Path"
            )
    if verify:
        out.append("Write-Output '--- verify'")
        out.append("$global:LASTEXITCODE = 0")
        out.append(verify)
        out.append(check)
    out.append(f"Write-Output {_psq('=== swdeploy: finished ' + title + ' ===')}")
    return "\r\n".join(out) + "\r\n"


def order_packages(packages: list[dict]) -> list[dict]:
    """Topologically sort selected packages by depends_on (path or name match)."""
    by_path = {p["path"]: p for p in packages}
    by_name = {}
    for p in packages:
        by_name.setdefault(str(p["manifest"].get("name", "")).lower(), p["path"])
    ordered, state = [], {}

    def visit(path: str, chain: list[str]):
        if state.get(path) == "done":
            return
        if state.get(path) == "visiting":
            raise ManifestError("Dependency cycle: " + " -> ".join(chain + [path]))
        state[path] = "visiting"
        for dep in by_path[path]["manifest"].get("depends_on") or []:
            dep = str(dep).strip("/")
            target = dep if dep in by_path else by_name.get(dep.lower())
            if target:
                visit(target, chain + [path])
        state[path] = "done"
        ordered.append(by_path[path])

    for p in packages:
        visit(p["path"], [])
    return ordered
