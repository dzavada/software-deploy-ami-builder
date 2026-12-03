"""FastAPI app: REST API + static web UI."""
from __future__ import annotations

import hashlib
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from botocore.exceptions import BotoCoreError, ClientError, NoCredentialsError, ProfileNotFound
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
import yaml
from pydantic import BaseModel, Field

from . import ai, aws, deployer, explorer, manifest
from .settings import ROOT_DIR, settings, update_settings
from .storage import StorageError, build_tree, clean_key, find_manifest, get_storage

app = FastAPI(title="S3 Software Deploy & AMI Builder")
STATIC = ROOT_DIR / "static"


def _code_hash() -> str:
    """Hash of the server's Python code, to tell when a running server is out of date."""
    h = hashlib.sha1()
    for f in sorted((ROOT_DIR / "app").glob("*.py")):
        h.update(f.name.encode()); h.update(f.read_bytes())
    return h.hexdigest()[:12]


CODE_AT_START = _code_hash()


@app.get("/api/version")
def version():
    disk = _code_hash()
    return {"running": CODE_AT_START, "on_disk": disk, "stale": disk != CODE_AT_START}


@app.exception_handler(StorageError)
@app.exception_handler(manifest.ManifestError)
@app.exception_handler(ai.AIError)
async def _known_error(_: Request, exc: Exception):
    return JSONResponse(status_code=400, content={"detail": str(exc)})


EXPIRED_CODES = {"ExpiredToken", "ExpiredTokenException", "RequestExpired", "InvalidClientTokenId",
                 "UnrecognizedClientException", "InvalidToken"}


def credentials_hint() -> str:
    who = f"profile '{settings.aws_profile}'" if settings.aws_profile else "the default credentials"
    return (f" Your AWS credentials ({who}) are expired or invalid. Refresh them (e.g. `aws sso login"
            f"{' --profile ' + settings.aws_profile if settings.aws_profile else ''}`, or renew the temporary keys "
            "in ~/.aws/credentials), or pick another profile in the top bar. No restart needed.")


@app.exception_handler(ClientError)
async def _aws_error(_: Request, exc: ClientError):
    err = exc.response.get("Error", {})
    hint = credentials_hint() if err.get("Code") in EXPIRED_CODES else ""
    return JSONResponse(status_code=400, content={"detail": f"AWS {err.get('Code')}: {str(err.get('Message', '')).rstrip('.')}.{hint}"})


@app.exception_handler(BotoCoreError)
async def _boto_error(_: Request, exc: BotoCoreError):
    hint = " Configure credentials (aws configure / AWS_PROFILE) or switch to Local demo mode in Settings." \
        if isinstance(exc, (NoCredentialsError, ProfileNotFound)) else ""
    if "expired" in str(exc).lower() or "token" in str(exc).lower():
        hint = credentials_hint()
    return JSONResponse(status_code=400, content={"detail": f"AWS: {exc}.{hint}"})


@app.exception_handler(Exception)
async def _unexpected(_: Request, exc: Exception):
    # botocore raises a bare RuntimeError when refreshed credentials are still
    # expired; surface that (and anything else) as a readable message.
    msg = str(exc) or exc.__class__.__name__
    if "credentials" in msg.lower() and "expired" in msg.lower():
        return JSONResponse(status_code=400, content={"detail": f"AWS: {msg}.{credentials_hint()}"})
    return JSONResponse(status_code=500, content={"detail": f"Unexpected error: {msg}"})


# ---------------------------------------------------------------- settings --

@app.get("/api/settings")
def get_settings():
    return settings.public()


@app.put("/api/settings")
def put_settings(body: dict):
    if body.get("mode") not in (None, "aws", "local"):
        raise HTTPException(400, "mode must be 'aws' or 'local'")
    if body.get("ai_provider") not in (None, "", *ai.PROVIDERS):
        raise HTTPException(400, f"ai_provider must be one of {', '.join(ai.PROVIDERS)}")
    return update_settings(body).public()


@app.get("/api/aws/profiles")
def aws_profiles():
    import boto3
    try:
        profiles = sorted(boto3.Session().available_profiles, key=str.lower)
    except BotoCoreError:
        profiles = []
    return {"current": settings.aws_profile, "profiles": profiles}


@app.get("/api/aws/check")
def aws_check():
    if settings.mode == "local":
        return {"mode": "local", "location": get_storage().location(), "ok": True}
    ident = aws.client("sts").get_caller_identity()
    storage = get_storage()
    storage.s3.head_bucket(Bucket=storage.bucket)
    return {"mode": "aws", "ok": True, "account": ident["Account"], "arn": ident["Arn"],
            "location": storage.location(), "region": settings.aws_region}


@app.get("/api/aws/resources")
def aws_resources():
    """Best-effort lists for the deploy form dropdowns."""
    if not explorer.credentials_available():
        return {"subnets": [], "security_groups": [], "key_pairs": [], "instance_profiles": [], "instances": []}
    ec2 = aws.client("ec2")
    out = {}

    def safe(name, fn):
        try:
            out[name] = fn()
        except (ClientError, BotoCoreError) as exc:
            out[name] = []
            out.setdefault("errors", []).append(f"{name}: {exc}")

    def tag_name(tags):
        return next((t["Value"] for t in tags or [] if t["Key"] == "Name"), "")

    safe("subnets", lambda: [
        {"id": s["SubnetId"], "label": f"{s['SubnetId']} {tag_name(s.get('Tags'))} ({s['AvailabilityZone']}, {s['CidrBlock']})"}
        for s in ec2.describe_subnets()["Subnets"]])
    safe("security_groups", lambda: [
        {"id": g["GroupId"], "label": f"{g['GroupId']} {g['GroupName']}"}
        for g in ec2.describe_security_groups()["SecurityGroups"]])
    safe("key_pairs", lambda: [{"id": k["KeyName"], "label": k["KeyName"]}
                               for k in ec2.describe_key_pairs()["KeyPairs"]])
    safe("instance_profiles", lambda: [
        {"id": p["InstanceProfileName"], "label": p["InstanceProfileName"]}
        for p in aws.client("iam").list_instance_profiles(MaxItems=200)["InstanceProfiles"]])
    safe("instances", lambda: [
        {"id": i["InstanceId"], "label": f"{i['InstanceId']} {tag_name(i.get('Tags'))} ({i['State']['Name']}, {i['InstanceType']})"}
        for r in ec2.describe_instances(Filters=[{"Name": "instance-state-name", "Values": ["running", "stopped"]}])["Reservations"]
        for i in r["Instances"]])
    return out


@app.get("/api/aws/ami/{ami_id}")
def ami_info(ami_id: str):
    if not explorer.credentials_available():
        return {"id": ami_id, "name": "(no AWS credentials)", "platform": "linux"}
    imgs = aws.client("ec2").describe_images(ImageIds=[ami_id])["Images"]
    if not imgs:
        raise HTTPException(404, "AMI not found")
    i = imgs[0]
    return {"id": i["ImageId"], "name": i.get("Name"), "description": i.get("Description"),
            "platform": "windows" if i.get("Platform") == "windows" else "linux",
            "architecture": i.get("Architecture"), "root_device": i.get("RootDeviceName"),
            "size_gb": next((b["Ebs"]["VolumeSize"] for b in i.get("BlockDeviceMappings", []) if "Ebs" in b), None)}


# ---------------------------------------------------------------- explorer --

@app.get("/api/aws/regions")
def aws_regions():
    return {"current": settings.aws_region, "regions": explorer.regions()}


@app.get("/api/aws/buckets")
def aws_buckets(region_only: bool = False):
    return {"region": settings.aws_region, "buckets": explorer.buckets(region_only)}


@app.get("/api/aws/amis")
def aws_amis(scope: str = "self", q: str = ""):
    try:
        return {"region": settings.aws_region, "amis": explorer.amis(scope, q), "presets": explorer.AMI_PRESETS}
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@app.get("/api/aws/instances")
def aws_instances():
    return {"region": settings.aws_region, "instances": explorer.instances()}


@app.get("/api/bedrock/models")
def bedrock_models():
    return {"region": settings.bedrock_region or settings.aws_region, "models": explorer.bedrock_models()}


# ----------------------------------------------------------------- catalog --

def _load_version(storage, category, package, version, files):
    path = "/".join(p for p in (category, package, version) if p)
    names = [f["name"] for f in files]
    entry = {"path": path, "category": category, "package": package, "version": version,
             "files": files, "manifest_file": None, "manifest": None, "valid": False,
             "errors": [], "warnings": []}
    mf = find_manifest(names)
    if not mf:
        entry["errors"] = ["No install.yaml in this folder."]
        return entry
    entry["manifest_file"] = mf
    try:
        text = storage.read_bytes(f"{path}/{mf}").decode("utf-8", "replace")
    except StorageError as exc:
        entry["errors"] = [str(exc)]
        return entry
    result = manifest.validate(text, names, path)
    entry.update(manifest=result["manifest"], valid=result["ok"],
                 errors=result["errors"], warnings=result["warnings"])
    return entry


BUNDLE_DIR = "_bundles"


def _signature(objects) -> str:
    h = hashlib.sha1()
    for o in sorted(objects, key=lambda o: o.key):
        h.update(f"{o.key}|{o.size}|{o.modified}\n".encode())
    return h.hexdigest()


def _bundle_id(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:60]


def _load_bundle(storage, key: str) -> dict:
    bid = key.rsplit("/", 1)[-1].rsplit(".", 1)[0]
    entry = {"id": bid, "key": key, "name": bid, "description": "", "packages": [], "error": ""}
    try:
        data = yaml.safe_load(storage.read_bytes(key).decode("utf-8", "replace")) or {}
        if not isinstance(data, dict):
            raise ValueError("bundle file must be a YAML mapping")
        pkgs = []
        for item in data.get("packages") or []:
            if isinstance(item, str):
                pkgs.append({"path": item.strip("/"), "options": {}})
            elif isinstance(item, dict) and item.get("path"):
                opts = item.get("options") or {}
                pkgs.append({"path": str(item["path"]).strip("/"),
                             "options": {str(k): "" if v is None else str(v) for k, v in opts.items()}})
        entry.update(name=str(data.get("name") or bid), description=str(data.get("description") or ""),
                     packages=pkgs)
    except Exception as exc:  # a broken bundle file must not break the catalog
        entry["error"] = f"Cannot read bundle: {exc}"
    return entry


def load_catalog() -> dict:
    storage = get_storage()
    objects = storage.list_all()
    tree = build_tree(objects)
    bundle_keys = [o.key for o in objects if not o.is_folder and o.key.startswith(BUNDLE_DIR + "/")
                   and o.key.lower().endswith((".yaml", ".yml"))]
    jobs = []
    for cat, pkgs in tree.items():
        for pkg, versions in pkgs.items():
            for ver, files in versions.items():
                jobs.append((cat, pkg, ver, files))
    with ThreadPoolExecutor(max_workers=16) as pool:
        loaded = list(pool.map(lambda j: _load_version(storage, *j), jobs))
        bundles = list(pool.map(lambda k: _load_bundle(storage, k), bundle_keys))
    by_path = {e["path"]: e for e in loaded}

    categories = []
    for cat in sorted(tree, key=str.lower):
        packages = []
        for pkg in sorted(tree[cat], key=str.lower):
            versions = [by_path["/".join(p for p in (cat, pkg, v) if p)]
                        for v in sorted(tree[cat][pkg], key=_version_key, reverse=True)]
            packages.append({"name": pkg, "versions": versions})
        categories.append({"name": cat, "packages": packages})
    bundles.sort(key=lambda b: b["name"].lower())
    return {"location": storage.location(), "mode": settings.mode, "categories": categories,
            "bundles": bundles, "signature": _signature(objects)}


def _version_key(v: str):
    return [int(p) if p.isdigit() else p for p in re.split(r"(\d+)", v)]


@app.get("/api/catalog")
def catalog():
    return load_catalog()


@app.get("/api/catalog/signature")
def catalog_signature():
    """Cheap change check: one listing, no file reads. The UI reloads the catalog when it changes."""
    return {"signature": _signature(get_storage().list_all())}


class BundlePackage(BaseModel):
    path: str
    options: dict[str, str] = Field(default_factory=dict)


class BundleBody(BaseModel):
    id: str = ""              # existing bundle id when editing; empty = new
    name: str
    description: str = ""
    packages: list[BundlePackage]


@app.put("/api/bundles")
def save_bundle(body: BundleBody):
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Give the bundle a name.")
    if not body.packages:
        raise HTTPException(400, "Add at least one package to the bundle.")
    storage = get_storage()
    bid = body.id.strip() or _bundle_id(name)
    if not re.match(r"^[a-z0-9][a-z0-9-]{0,59}$", bid):
        raise HTTPException(400, "Use letters or numbers in the bundle name.")
    key = f"{BUNDLE_DIR}/{bid}.yaml"
    if not body.id:
        existing = {o.key for o in storage.list_all()}
        if key in existing or f"{BUNDLE_DIR}/{bid}.yml" in existing:
            raise HTTPException(409, f"A bundle with the id '{bid}' already exists; choose another name.")
    doc = {"name": name, "description": body.description.strip(), "packages": []}
    for p in body.packages:
        opts = {k: v for k, v in p.options.items() if str(v).strip() != ""}
        doc["packages"].append({"path": clean_key(p.path).strip("/"), **({"options": opts} if opts else {})})
    text = ("# Software bundle: a named set of packages selected together on the Deploy page.\n"
            + yaml.safe_dump(doc, sort_keys=False, allow_unicode=True))
    storage.write(key, text.encode("utf-8"))
    return {"id": bid, "key": key}


@app.delete("/api/bundles/{bundle_id}")
def delete_bundle(bundle_id: str):
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$", bundle_id):
        raise HTTPException(400, "Invalid bundle id.")
    storage = get_storage()
    for ext in (".yaml", ".yml"):
        key = f"{BUNDLE_DIR}/{bundle_id}{ext}"
        if any(o.key == key for o in storage.list_all()):
            storage.delete(key)
            return {"deleted": key}
    raise HTTPException(404, "Bundle not found.")


@app.get("/api/file")
def read_file(key: str):
    key = clean_key(key)
    data = get_storage().read_bytes(key)
    if len(data) > 2_000_000:
        raise HTTPException(400, "File too large to open in the editor.")
    return {"key": key, "content": data.decode("utf-8", "replace"), "version": _content_version(data)}


def _content_version(data: bytes) -> str:
    return hashlib.sha1(data).hexdigest()[:16]


class SaveFile(BaseModel):
    key: str
    content: str
    force: bool = False        # save even if the manifest has validation errors
    base_version: str = ""     # version the editor opened; a different current version is a conflict
    overwrite: bool = False    # save even though the file changed since it was opened


@app.put("/api/file")
def save_file(body: SaveFile):
    key = clean_key(body.key)
    storage = get_storage()
    if body.base_version and not body.overwrite:
        # Don't silently overwrite a change made elsewhere (another tab, person, or tool)
        # since this editor opened the file.
        try:
            current = storage.read_bytes(key)
        except StorageError:
            current = None   # deleted meanwhile: saving recreates it
        if current is not None and _content_version(current) != body.base_version:
            return JSONResponse(status_code=409, content={
                "detail": f"{key} was changed in the repository after you opened it.",
                "conflict": True, "current": current.decode("utf-8", "replace"),
                "version": _content_version(current)})
    result = None
    content = body.content
    if key.lower().endswith((".yaml", ".yml")):
        content = manifest.strip_fences(content)
        folder = key.rsplit("/", 1)[0] if "/" in key else ""
        result = manifest.validate(content, _folder_files(folder) if folder else None, folder)
        if not result["ok"] and not body.force:
            return JSONResponse(status_code=422, content={"detail": "Manifest has errors", "validation": result})
    storage.write(key, content.encode("utf-8"))
    return {"saved": key, "validation": result, "content": content,
            "version": _content_version(content.encode("utf-8"))}


@app.delete("/api/file")
def delete_file(key: str):
    key = clean_key(key, allow_folder=True)
    get_storage().delete(key)
    return {"deleted": key}


@app.post("/api/upload")
async def upload(path: str = Form(...), files: list[UploadFile] = File(...)):
    folder = clean_key(path)
    storage = get_storage()
    saved = []
    for f in files:
        name = Path(f.filename or "").name
        if not name:
            continue
        key = f"{folder}/{name}"
        storage.write(key, f.file)
        saved.append(key)
    return {"uploaded": saved}


class NewPackage(BaseModel):
    category: str
    name: str
    version: str = ""
    template: bool = True
    platform: str = "linux"


@app.post("/api/package")
def new_package(body: NewPackage):
    folder = clean_key("/".join(p for p in (body.category, body.name, body.version) if p.strip()))
    if folder.count("/") < 1:
        raise HTTPException(400, "Category and package name are required.")
    storage = get_storage()
    if body.platform not in ("linux", "windows"):
        raise HTTPException(400, "platform must be 'linux' or 'windows'")
    if body.template:
        storage.write(f"{folder}/install.yaml",
                      manifest.new_template(body.category, body.name, body.version, body.platform).encode())
    else:
        storage.make_folder(folder)
    return {"path": folder}


class ValidateBody(BaseModel):
    content: str
    path: str = ""
    options: dict = Field(default_factory=dict)


@app.post("/api/validate")
def validate(body: ValidateBody):
    files = None
    if body.path:
        files = _folder_files(clean_key(body.path))
    result = manifest.validate(body.content, files, body.path)
    preview = None
    if result["ok"]:
        try:
            platform, preview = manifest.render_script(
                result["manifest"], body.path or "package", files or [], body.options,
                lambda name: f"<presigned-url:{name}>")
        except manifest.ManifestError as exc:
            result["errors"].append(str(exc))
            result["ok"] = False
    return {**result, "script": preview}


def _folder_files(folder: str) -> list[str]:
    prefix = folder.rstrip("/") + "/"
    return [o.key[len(prefix):] for o in get_storage().list_all()
            if o.key.startswith(prefix) and not o.is_folder]


# ---------------------------------------------------------------------- AI --

class AIBody(BaseModel):
    provider: str
    model: str = ""
    prompt: str = ""
    current_yaml: str = ""
    path: str = ""
    platform: str = ""        # "linux" | "windows" | "" (auto: YAML, then folder/installer types)


@app.post("/api/ai/generate")
def ai_generate(body: AIBody):
    files = _folder_files(clean_key(body.path)) if body.path else []
    platform = body.platform if body.platform in ("linux", "windows") else ""
    if not platform:   # auto: folder name / installer types first, then the current YAML
        platform = manifest.infer_platform(body.path, files)[0] or ""
    if not platform and body.current_yaml.strip():
        try:
            platform = str(manifest.parse(body.current_yaml).get("platform") or "").lower()
        except manifest.ManifestError:
            platform = ""
    platform = platform if platform in ("linux", "windows") else "linux"
    folder_files = files if body.path else None

    result = ai.generate(body.provider, body.model, body.prompt, body.current_yaml, files, body.path, platform)
    problems = _platform_problems(result["yaml"], platform, folder_files, body.path)
    if problems:
        # One corrective retry: the model wrote the wrong OS (e.g. bash for a Windows package).
        fix = (f"{body.prompt}\n\nYour previous answer was NOT a correct {platform.title()} manifest: "
               f"{' '.join(problems)} Rewrite the whole manifest for {platform.title()}.")
        retry = ai.generate(body.provider, body.model, fix, result["yaml"], files, body.path, platform)
        retry["note"] = (str(retry.get("note") or "") + f" Retried once: the first answer was not a "
                         f"{platform.title()} manifest.").strip()
        result = retry
    # The chosen Target OS always wins for the platform field.
    result["yaml"] = manifest.set_platform(result["yaml"], platform)
    result["platform"] = platform
    result["validation"] = manifest.validate(result["yaml"], folder_files, body.path)
    return result


def _platform_problems(text: str, platform: str, files, path) -> list[str]:
    v = manifest.validate(text, files, path)
    if not v.get("manifest"):
        return []
    out = []
    got = str(v["manifest"].get("platform") or "linux").lower()
    if got != platform:
        out.append(f"It set platform: {got}.")
    out += [w for w in v["warnings"] if "steps contain" in w or "need TWO backslashes" in w]
    return out


# ------------------------------------------------------------------ deploy --

class Tag(BaseModel):
    Key: str
    Value: str = ""


class DeployBody(BaseModel):
    source: str                       # "ami" | "instance"
    ami_id: str = ""
    instance_id: str = ""
    instance_type: str = ""
    instance_name: str = ""
    subnet_id: str = ""
    security_group_ids: str = ""
    key_name: str = ""
    instance_profile: str = ""
    volume_size: int | None = None
    packages: list[str]
    options: dict[str, dict] = Field(default_factory=dict)  # path -> {key: value}
    create_ami: bool = False
    ami_name: str = ""
    ami_description: str = ""
    reboot: bool = True
    terminate_after: bool = False
    tags: list[Tag] = Field(default_factory=list)


def _plan(body: DeployBody) -> list[dict]:
    if not body.packages:
        raise HTTPException(400, "Select at least one package.")
    cat = load_catalog()
    by_path = {v["path"]: v for c in cat["categories"] for p in c["packages"] for v in p["versions"]}
    selected = []
    for path in body.packages:
        entry = by_path.get(path)
        if not entry:
            raise HTTPException(400, f"Package {path} not found.")
        if not entry["valid"]:
            raise HTTPException(400, f"{path} has manifest errors: {'; '.join(entry['errors'])}")
        names = {f["name"] for f in entry["files"]}
        missing = [f for f in entry["manifest"].get("files") or [] if f not in names]
        if missing and settings.mode == "aws":
            raise HTTPException(400, f"{path}: installer file(s) not uploaded yet: {', '.join(missing)}")
        opts = body.options.get(path, {})
        manifest.resolve_options(entry["manifest"], opts)   # validates option values
        selected.append({"path": path, "manifest": entry["manifest"], "files": entry["files"], "options": opts})
    platforms = {str(p["manifest"].get("platform", "linux")).lower() for p in selected}
    if len(platforms) > 1:
        raise HTTPException(400, "Selected packages mix Linux and Windows; deploy them separately.")
    target = _target_platform(body)
    if target and platforms and target not in platforms:
        pkg = platforms.pop()
        raise HTTPException(400, f"The target {'AMI' if body.source == 'ami' else 'instance'} runs "
                                 f"{target.title()}, but the selected packages are {pkg.title()} installers.")
    return manifest.order_packages(selected)


def _target_platform(body) -> str | None:
    """OS of the chosen AMI/instance ('linux'/'windows'), or None if it can't be checked."""
    if settings.mode != "aws":
        return None
    try:
        ec2 = aws.client("ec2")
        if body.source == "ami" and body.ami_id.strip():
            imgs = ec2.describe_images(ImageIds=[body.ami_id.strip()]).get("Images") or []
            return ("windows" if imgs[0].get("Platform") == "windows" else "linux") if imgs else None
        if body.source == "instance" and body.instance_id.strip():
            res = ec2.describe_instances(InstanceIds=[body.instance_id.strip()]).get("Reservations") or []
            inst = [i for r in res for i in r.get("Instances", [])]
            return ("windows" if inst[0].get("Platform") == "windows" else "linux") if inst else None
    except (ClientError, BotoCoreError):
        return None   # the deploy itself reports a bad ID or credentials
    return None


@app.post("/api/deploy/preview")
def deploy_preview(body: DeployBody):
    plan = _plan(body)
    scripts = []
    for p in plan:
        names = [f["name"] for f in p["files"]]
        platform, script = manifest.render_script(p["manifest"], p["path"], names, p["options"],
                                                  lambda n: f"<presigned-url:{n}>")
        scripts.append({"path": p["path"], "platform": platform, "script": script})
    return {"order": [p["path"] for p in plan], "scripts": scripts}


@app.post("/api/deploy")
def deploy(body: DeployBody):
    if body.source not in ("ami", "instance"):
        raise HTTPException(400, "source must be 'ami' or 'instance'")
    if body.source == "ami" and not re.match(r"^ami-[0-9a-zA-Z]+$", body.ami_id.strip()):
        raise HTTPException(400, "Enter a valid AMI ID (ami-...).")
    if body.source == "instance" and not re.match(r"^i-[0-9a-zA-Z]+$", body.instance_id.strip()):
        raise HTTPException(400, "Enter a valid instance ID (i-...).")
    if body.create_ami:
        if not re.match(r"^[A-Za-z0-9()\[\] ./'@_-]{3,128}$", body.ami_name):
            raise HTTPException(400, "AMI name must be 3-128 characters: letters, numbers, spaces and ()[]./-'@_")
        if any(t.Key.lower().startswith("aws:") for t in body.tags):
            raise HTTPException(400, "Tag keys may not start with 'aws:'.")
    plan = _plan(body)
    req = body.model_dump()
    req["ami_id"] = req["ami_id"].strip()
    req["instance_id"] = req["instance_id"].strip()
    req["tags"] = [t.model_dump() for t in body.tags if t.Key.strip()]
    job = deployer.start(req, plan)
    return job.to_dict()


@app.get("/api/jobs")
def list_jobs():
    return deployer.store.list()


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = deployer.store.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    return job


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str):
    job = deployer.store.live(job_id)
    if not job or job.status not in ("queued", "running"):
        raise HTTPException(400, "Job is not running.")
    job.cancel_event.set()
    job.info("Cancellation requested.")
    return {"ok": True}


JOB_ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$")


@app.delete("/api/jobs/{job_id}")
def delete_job(job_id: str):
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(400, "Invalid job id.")
    try:
        if not deployer.store.delete(job_id):
            raise HTTPException(404, "Job not found")
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"deleted": [job_id]}


class ClearJobs(BaseModel):
    which: str = "finished"   # "finished" (every job not running) | "failed" (failed/cancelled/interrupted)


@app.post("/api/jobs/clear")
def clear_jobs(body: ClearJobs):
    statuses = {"failed": ("failed", "cancelled", "interrupted")}.get(body.which)
    deleted = []
    for j in deployer.store.list():
        if j["status"] in ("queued", "running"):
            continue
        if statuses and j["status"] not in statuses:
            continue
        if deployer.store.delete(j["id"]):
            deleted.append(j["id"])
    return {"deleted": deleted}


# ------------------------------------------------------------------ static --

app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")
