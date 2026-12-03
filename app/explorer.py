"""Read-only discovery of AWS resources: regions, S3 buckets, AMIs, instances,
and Bedrock models. Works in both modes (it only needs AWS credentials)."""
from __future__ import annotations

from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from . import aws
from .settings import settings

FALLBACK_REGIONS = [
    "us-east-1", "us-east-2", "us-west-1", "us-west-2", "ca-central-1", "eu-west-1", "eu-west-2",
    "eu-central-1", "eu-north-1", "ap-southeast-1", "ap-southeast-2", "ap-northeast-1", "ap-south-1",
    "sa-east-1",
]

# Handy name searches for common VFX base images (public AMIs).
AMI_PRESETS = [
    {"label": "Rocky Linux 9", "q": "Rocky-9-EC2-Base"},
    {"label": "Rocky Linux 8", "q": "Rocky-8-EC2-Base"},
    {"label": "RHEL 9", "q": "RHEL-9"},
    {"label": "Amazon Linux 2023", "q": "al2023-ami-2023"},
    {"label": "Ubuntu 24.04", "q": "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server"},
    {"label": "Windows Server 2022", "q": "Windows_Server-2022-English-Full-Base"},
    {"label": "Windows Server 2025", "q": "Windows_Server-2025-English-Full-Base"},
]


def _name(tags) -> str:
    return next((t["Value"] for t in tags or [] if t["Key"] == "Name"), "")


def regions() -> list[str]:
    try:
        resp = aws.client("ec2").describe_regions(AllRegions=False)
        return sorted(r["RegionName"] for r in resp["Regions"])
    except (ClientError, BotoCoreError):
        return FALLBACK_REGIONS


def buckets(region_only: bool) -> list[dict]:
    s3 = aws.client("s3")
    out, token = [], None
    while True:
        kwargs = {"MaxBuckets": 1000}
        if token:
            kwargs["ContinuationToken"] = token
        resp = s3.list_buckets(**kwargs)
        for b in resp.get("Buckets", []):
            out.append({"name": b["Name"], "region": b.get("BucketRegion"),
                        "created": b["CreationDate"].isoformat() if b.get("CreationDate") else None})
        token = resp.get("ContinuationToken")
        if not token:
            break
    # Older endpoints may not return BucketRegion; look those up individually.
    for b in out:
        if not b["region"]:
            try:
                loc = s3.get_bucket_location(Bucket=b["name"]).get("LocationConstraint")
                b["region"] = loc or "us-east-1"
            except ClientError:
                b["region"] = "unknown"
    if region_only:
        out = [b for b in out if b["region"] == settings.aws_region]
    return sorted(out, key=lambda b: b["name"])


def amis(scope: str, query: str = "", limit: int = 200) -> list[dict]:
    ec2 = aws.client("ec2")
    kwargs: dict = {"Filters": [{"Name": "state", "Values": ["available", "pending"]}]}
    if scope == "self":
        kwargs["Owners"] = ["self"]
    elif scope == "shared":
        kwargs["ExecutableUsers"] = ["self"]
    elif scope == "public":
        if len(query.strip()) < 3:
            raise ValueError("Enter at least 3 characters to search public AMIs (or pick a preset).")
        kwargs["Filters"].append({"Name": "is-public", "Values": ["true"]})
    else:
        raise ValueError("scope must be self, shared or public")
    if query.strip():
        kwargs["Filters"].append({"Name": "name", "Values": [f"*{query.strip()}*"]})

    images = []
    pages = ec2.get_paginator("describe_images").paginate(
        **kwargs, PaginationConfig={"MaxItems": 1000, "PageSize": 1000})
    for page in pages:
        images.extend(page["Images"])
    images.sort(key=lambda i: i.get("CreationDate", ""), reverse=True)
    out = []
    for i in images[:limit]:
        root = next((b["Ebs"].get("VolumeSize") for b in i.get("BlockDeviceMappings", [])
                     if b.get("DeviceName") == i.get("RootDeviceName") and "Ebs" in b), None)
        out.append({
            "id": i["ImageId"], "name": i.get("Name", ""), "description": i.get("Description", ""),
            "owner": i.get("ImageOwnerAlias") or i.get("OwnerId"), "state": i.get("State"),
            "platform": "windows" if i.get("Platform") == "windows" else "linux",
            "platform_details": i.get("PlatformDetails", ""), "arch": i.get("Architecture"),
            "created": i.get("CreationDate"), "root_size": root, "tag_name": _name(i.get("Tags")),
            "tags": {t["Key"]: t["Value"] for t in i.get("Tags", [])},
        })
    return out


def instances() -> list[dict]:
    ec2, ssm = aws.client("ec2"), aws.client("ssm")
    out = []
    pages = ec2.get_paginator("describe_instances").paginate(
        Filters=[{"Name": "instance-state-name", "Values": ["pending", "running", "stopping", "stopped"]}])
    for page in pages:
        for r in page["Reservations"]:
            for i in r["Instances"]:
                out.append({
                    "id": i["InstanceId"], "name": _name(i.get("Tags")), "state": i["State"]["Name"],
                    "type": i["InstanceType"], "image_id": i.get("ImageId"),
                    "platform": "windows" if i.get("Platform") == "windows" else "linux",
                    "private_ip": i.get("PrivateIpAddress"), "launched": i["LaunchTime"].isoformat(),
                    "profile": (i.get("IamInstanceProfile") or {}).get("Arn", "").split("/")[-1],
                    "ssm": None,
                })
    # SSM reachability, so you can see which instances are deployable right away.
    try:
        ping = {}
        for page in ssm.get_paginator("describe_instance_information").paginate():
            for info in page["InstanceInformationList"]:
                ping[info["InstanceId"]] = info.get("PingStatus")
        for i in out:
            i["ssm"] = ping.get(i["id"], "Not registered")
    except (ClientError, BotoCoreError):
        pass
    return sorted(out, key=lambda i: (i["state"] != "running", i["name"].lower(), i["id"]))


# ----------------------------------------------------------------- bedrock --

def bedrock_client(service: str):
    session = aws.session()
    region = settings.bedrock_region or settings.aws_region
    return session.client(service, region_name=region,
                          config=Config(read_timeout=600, retries={"max_attempts": 3, "mode": "standard"}))


# Display names for provider prefixes in model / inference-profile IDs, used when
# the foundation-model list doesn't name the provider (e.g. "us.meta.llama...").
_PROVIDER_NAMES = {
    "amazon": "Amazon", "anthropic": "Anthropic", "cohere": "Cohere", "meta": "Meta",
    "mistral": "Mistral AI", "deepseek": "DeepSeek", "openai": "OpenAI", "google": "Google",
    "qwen": "Qwen", "writer": "Writer", "xai": "xAI", "minimax": "MiniMax", "moonshot": "Moonshot AI",
    "moonshotai": "Moonshot AI", "nvidia": "NVIDIA", "zai": "Z.AI", "ai21": "AI21 Labs",
    "stability": "Stability AI", "twelvelabs": "TwelveLabs", "luma": "Luma AI",
}
# Models that report text in/out but can't answer a plain text prompt through the
# Converse API: rerankers, embeddings, speech-to-speech and video-only models.
_NOT_CHAT = ("rerank", "embed", "sonic", "pegasus", "marengo")
# Prefixes of cross-region inference profile IDs ("us.", "eu.", "global.", ...).
_GEO_PREFIXES = {"us", "eu", "apac", "ap", "us-gov", "ca", "jp", "au", "global"}


def _id_provider(model_id: str) -> str:
    parts = model_id.split(".")
    if len(parts) > 1 and parts[0] in _GEO_PREFIXES:
        parts = parts[1:]
    key = parts[0].lower()
    return _PROVIDER_NAMES.get(key, key[:1].upper() + key[1:])


def _paged(fn, key: str, **kwargs):
    token = None
    while True:
        resp = fn(**kwargs, **({"nextToken": token} if token else {}))
        yield from resp.get(key, [])
        token = resp.get("nextToken")
        if not token:
            return


def bedrock_models() -> list[dict]:
    """Every Bedrock model in the region that takes text and returns text, from
    any provider: on-demand foundation models plus inference profiles.

    Many newer models (including recent Claude and Amazon Nova models) can only
    be invoked through an inference profile ID such as "us.anthropic....", so
    both lists are returned. Legacy models are kept (they still work until their
    end-of-life date) but marked. Image, video and embedding models are left out
    because the assistant needs a text answer.
    """
    br = bedrock_client("bedrock")
    out = []
    by_id = {}  # modelId -> foundation model summary, for every model in the region
    for m in br.list_foundation_models()["modelSummaries"]:
        by_id[m["modelId"]] = m

    def text_model(m: dict) -> bool:
        if any(w in m["modelId"].lower() for w in _NOT_CHAT):
            return False
        return "TEXT" in m.get("inputModalities", []) and "TEXT" in m.get("outputModalities", [])

    def provider_of(m: dict | None, fallback_id: str) -> str:
        # Normalise through the ID prefix so "Amazon" and "amazon" end up in one group.
        name = (m or {}).get("providerName", "")
        return _PROVIDER_NAMES.get(name.lower().replace(" ", "").replace(".", ""), name) or _id_provider(fallback_id)

    for m in by_id.values():
        if not text_model(m) or "ON_DEMAND" not in m.get("inferenceTypesSupported", []):
            continue
        out.append({"id": m["modelId"], "name": m.get("modelName", m["modelId"]),
                    "provider": provider_of(m, m["modelId"]), "kind": "on-demand",
                    "legacy": m.get("modelLifecycle", {}).get("status") == "LEGACY"})

    for kind, ptype in (("inference profile", "SYSTEM_DEFINED"), ("application profile", "APPLICATION")):
        try:
            for p in _paged(br.list_inference_profiles, "inferenceProfileSummaries", maxResults=1000, typeEquals=ptype):
                if p.get("status") != "ACTIVE":
                    continue
                models = [by_id.get(x.get("modelArn", "").split("/")[-1]) for x in p.get("models", [])]
                known = [m for m in models if m]
                if known and not any(text_model(m) for m in known):
                    continue  # image / video / embedding profile
                pid = p["inferenceProfileId"]
                base = known[0] if known else None
                out.append({"id": pid if ptype == "SYSTEM_DEFINED" else p.get("inferenceProfileArn", pid),
                            "name": p.get("inferenceProfileName", pid),
                            "provider": provider_of(base, base["modelId"] if base else pid), "kind": kind,
                            "legacy": bool(base) and base.get("modelLifecycle", {}).get("status") == "LEGACY"})
        except (ClientError, BotoCoreError):
            pass  # older regions / missing permission: the on-demand list still works
    out.sort(key=lambda m: (m["provider"].lower(), m["legacy"], m["name"].lower(), m["kind"]))
    return out


def credentials_available() -> bool:
    try:
        return aws.session().get_credentials() is not None
    except BotoCoreError:
        return False
