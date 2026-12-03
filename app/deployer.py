"""Deployment jobs.

A job:
  1. gets a build instance (launches one from an AMI, or uses an existing
     instance),
  2. waits until the instance is registered with SSM,
  3. runs each package's rendered install script through SSM Run Command
     (in depends_on order), streaming status and output,
  4. optionally creates an AMI (with tags on the image and its snapshots),
     and optionally terminates the build instance afterwards.

Installer files are fetched on the instance through presigned S3 URLs, so the
instance needs SSM access (AmazonSSMManagedInstanceCore) and outbound HTTPS,
but no S3 permissions and no AWS CLI.

In "local" mode the same flow is simulated so the UI can be tried offline.
"""
from __future__ import annotations

import json
import threading
import time
import traceback
import uuid
from datetime import datetime, timezone

from . import aws, manifest
from .settings import DATA_DIR, settings
from .storage import RESERVED_PREFIX, get_storage

JOBS_DIR = DATA_DIR / "jobs"
SSM_INLINE_LIMIT = 48_000   # larger scripts are staged in S3 and fetched by URL
POLL = 5


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Cancelled(Exception):
    pass


class Job:
    def __init__(self, request: dict, packages: list[dict]):
        self.id = datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
        self.request = request
        self.packages = packages        # [{path, manifest, files, options}]
        self.status = "queued"
        self.created = now()
        self.finished = None
        self.instance_id = request.get("instance_id") or None
        self.ami_id = None
        self.error = None
        self.steps: list[dict] = []
        self.log: list[str] = []
        self.cancel_event = threading.Event()
        self._lock = threading.Lock()
        self.mode = settings.mode
        self.region = settings.aws_region

    # -- state helpers ----------------------------------------------------
    def add_step(self, key: str, title: str) -> None:
        self.steps.append({"key": key, "title": title, "status": "pending",
                           "started": None, "ended": None, "detail": "", "output": ""})

    def step(self, key: str) -> dict:
        return next(s for s in self.steps if s["key"] == key)

    def set_step(self, key: str, **fields) -> None:
        with self._lock:
            s = self.step(key)
            if fields.get("status") == "running" and not s["started"]:
                s["started"] = now()
            if fields.get("status") in ("done", "failed", "skipped", "cancelled"):
                s["ended"] = now()
            s.update(fields)
        self.save()

    def info(self, msg: str) -> None:
        with self._lock:
            self.log.append(f"[{now()}] {msg}")
        self.save()

    def check_cancel(self) -> None:
        if self.cancel_event.is_set():
            raise Cancelled()

    def to_dict(self, full: bool = True) -> dict:
        d = {
            "id": self.id, "status": self.status, "created": self.created, "finished": self.finished,
            "instance_id": self.instance_id, "ami_id": self.ami_id, "error": self.error,
            "mode": self.mode, "region": self.region,
            "packages": [p["path"] for p in self.packages],
            "create_ami": bool(self.request.get("create_ami")),
            "source": self.request.get("source"),
        }
        if full:
            d["steps"] = self.steps
            d["log"] = self.log[-500:]
            req = dict(self.request)
            d["request"] = req
        return d

    def save(self) -> None:
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        with self._lock:
            data = self.to_dict()
        (JOBS_DIR / f"{self.id}.json").write_text(json.dumps(data, indent=2, default=str))


class JobStore:
    def __init__(self):
        self.jobs: dict[str, Job | dict] = {}
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        for f in sorted(JOBS_DIR.glob("*.json")):
            try:
                data = json.loads(f.read_text())
            except json.JSONDecodeError:
                continue
            if data.get("status") in ("queued", "running"):
                data["status"] = "interrupted"
                data["error"] = "The server restarted while this job was running."
            self.jobs[data["id"]] = data

    def add(self, job: Job) -> None:
        self.jobs[job.id] = job

    def get(self, job_id: str) -> dict | None:
        j = self.jobs.get(job_id)
        if j is None:
            return None
        return j.to_dict() if isinstance(j, Job) else j

    def live(self, job_id: str) -> Job | None:
        j = self.jobs.get(job_id)
        return j if isinstance(j, Job) else None

    def delete(self, job_id: str) -> bool:
        """Forget a finished job and remove its file. Running jobs can't be deleted."""
        j = self.jobs.get(job_id)
        if j is None:
            return False
        status = j.status if isinstance(j, Job) else j.get("status")
        if status in ("queued", "running"):
            raise ValueError("Job is still running; cancel it first.")
        self.jobs.pop(job_id, None)
        (JOBS_DIR / f"{job_id}.json").unlink(missing_ok=True)
        return True

    def list(self) -> list[dict]:
        out = []
        for j in self.jobs.values():
            d = j.to_dict(full=False) if isinstance(j, Job) else {k: v for k, v in j.items() if k not in ("steps", "log", "request")}
            out.append(d)
        return sorted(out, key=lambda d: d["created"], reverse=True)


store = JobStore()


def start(request: dict, packages: list[dict]) -> Job:
    job = Job(request, packages)
    job.add_step("instance", "Launch build instance" if request["source"] == "ami" else "Check existing instance")
    job.add_step("ssm", "Wait for SSM agent")
    for p in packages:
        job.add_step(f"pkg:{p['path']}", f"Install {p['manifest'].get('name')} {p['manifest'].get('version')}")
    if request.get("create_ami"):
        job.add_step("ami", "Create AMI and apply tags")
        if request.get("terminate_after"):
            job.add_step("terminate", "Terminate build instance")
    job.save()
    store.add(job)
    runner = SimulatedRunner(job) if job.mode == "local" else AwsRunner(job)
    threading.Thread(target=runner.run, name=f"job-{job.id}", daemon=True).start()
    return job


# --------------------------------------------------------------- runners --

class BaseRunner:
    def __init__(self, job: Job):
        self.job = job
        self.storage = get_storage()

    def run(self) -> None:
        job = self.job
        job.status = "running"
        job.info(f"Job started ({job.mode} mode, region {job.region}).")
        current = None
        try:
            current = "instance"
            self.prepare_instance()
            job.check_cancel()
            current = "ssm"
            self.wait_ssm()
            for p in job.packages:
                job.check_cancel()
                current = f"pkg:{p['path']}"
                self.install(p)
            if job.request.get("create_ami"):
                job.check_cancel()
                current = "ami"
                self.create_ami()
                if job.request.get("terminate_after"):
                    current = "terminate"
                    self.terminate()
            job.status = "succeeded"
            job.info("Job finished successfully.")
        except Cancelled:
            job.status = "cancelled"
            if current:
                job.set_step(current, status="cancelled")
            job.info("Job cancelled by user. The build instance was left running for inspection.")
        except Exception as exc:  # noqa: BLE001 - surface every failure in the UI
            job.status = "failed"
            job.error = str(exc)
            if current:
                job.set_step(current, status="failed", detail=str(exc))
            job.info(f"ERROR: {exc}")
            job.info(traceback.format_exc(limit=3))
        finally:
            for s in job.steps:
                if s["status"] == "pending":
                    s["status"] = "skipped"
            job.finished = now()
            job.save()

    def render(self, p: dict) -> tuple[str, str]:
        hours = settings.presign_hours * 3600
        files_by_name = {f["name"]: f["key"] for f in p["files"]}
        return manifest.render_script(
            p["manifest"], p["path"], list(files_by_name), p.get("options"),
            lambda name: self.storage.presign(files_by_name[name], hours),
        )

    def sleep(self, seconds: float) -> None:
        if self.job.cancel_event.wait(seconds):
            raise Cancelled()

    def ami_tags(self) -> list[dict]:
        tags = {t["Key"]: t["Value"] for t in self.job.request.get("tags", []) if t.get("Key")}
        tags.setdefault("Name", self.job.request.get("ami_name", ""))
        tags.setdefault("swdeploy:job", self.job.id)
        pkgs = ", ".join(f"{p['manifest'].get('name')} {p['manifest'].get('version')}" for p in self.job.packages)
        tags.setdefault("swdeploy:packages", pkgs[:255])
        return [{"Key": k[:128], "Value": str(v)[:256]} for k, v in tags.items()]


class AwsRunner(BaseRunner):
    def __init__(self, job: Job):
        super().__init__(job)
        self.ec2 = aws.client("ec2")
        self.ssm = aws.client("ssm")

    def prepare_instance(self) -> None:
        job, req = self.job, self.job.request
        job.set_step("instance", status="running")
        if req["source"] == "instance":
            desc = self.ec2.describe_instances(InstanceIds=[req["instance_id"]])
            inst = desc["Reservations"][0]["Instances"][0]
            state = inst["State"]["Name"]
            if state == "stopped":
                job.info(f"Starting stopped instance {job.instance_id}.")
                self.ec2.start_instances(InstanceIds=[job.instance_id])
                self.ec2.get_waiter("instance_running").wait(InstanceIds=[job.instance_id])
            elif state != "running":
                raise RuntimeError(f"Instance {job.instance_id} is {state}.")
            job.set_step("instance", status="done", detail=f"{job.instance_id} ({inst['InstanceType']})")
            return

        image = self.ec2.describe_images(ImageIds=[req["ami_id"]])["Images"][0]
        params = {
            "ImageId": req["ami_id"],
            "InstanceType": req.get("instance_type") or settings.default_instance_type,
            "MinCount": 1, "MaxCount": 1,
            "MetadataOptions": {"HttpTokens": "required", "HttpEndpoint": "enabled"},
            "TagSpecifications": [{
                "ResourceType": "instance",
                "Tags": [{"Key": "Name", "Value": req.get("instance_name") or f"swdeploy-build-{job.id}"},
                         {"Key": "swdeploy:job", "Value": job.id}],
            }],
        }
        if req.get("subnet_id"):
            params["SubnetId"] = req["subnet_id"]
        sgs = [s.strip() for s in (req.get("security_group_ids") or "").split(",") if s.strip()]
        if sgs:
            params["SecurityGroupIds"] = sgs
        if req.get("key_name"):
            params["KeyName"] = req["key_name"]
        if req.get("instance_profile"):
            prof = req["instance_profile"]
            params["IamInstanceProfile"] = {"Arn": prof} if prof.startswith("arn:") else {"Name": prof}
        if req.get("volume_size"):
            params["BlockDeviceMappings"] = [{
                "DeviceName": image["RootDeviceName"],
                "Ebs": {"VolumeSize": int(req["volume_size"]), "VolumeType": "gp3", "DeleteOnTermination": True},
            }]
        job.info(f"Launching {params['InstanceType']} from {req['ami_id']} ({image.get('Name', '')}).")
        res = self.ec2.run_instances(**params)
        job.instance_id = res["Instances"][0]["InstanceId"]
        job.set_step("instance", detail=f"{job.instance_id} launching...")
        while True:
            self.sleep(POLL)
            inst = self.ec2.describe_instances(InstanceIds=[job.instance_id])["Reservations"][0]["Instances"][0]
            state = inst["State"]["Name"]
            if state == "running":
                break
            if state in ("terminated", "shutting-down", "stopped"):
                raise RuntimeError(f"Instance entered state {state}: {inst.get('StateReason', {}).get('Message', '')}")
        job.set_step("instance", status="done",
                     detail=f"{job.instance_id} running ({inst.get('PrivateIpAddress', 'no IP')})")

    def wait_ssm(self) -> None:
        job = self.job
        job.set_step("ssm", status="running", detail="Waiting for the instance to register with Systems Manager...")
        deadline = time.time() + 20 * 60
        while time.time() < deadline:
            info = self.ssm.describe_instance_information(
                Filters=[{"Key": "InstanceIds", "Values": [job.instance_id]}]
            )["InstanceInformationList"]
            if info and info[0].get("PingStatus") == "Online":
                i = info[0]
                job.set_step("ssm", status="done",
                             detail=f"{i.get('PlatformName', '')} {i.get('PlatformVersion', '')}, agent {i.get('AgentVersion', '')}")
                self.platform = "windows" if i.get("PlatformType") == "Windows" else "linux"
                return
            self.sleep(10)
        raise RuntimeError(
            "Instance did not come online in SSM within 20 minutes. Check that it has an instance profile "
            "with AmazonSSMManagedInstanceCore, the SSM agent is installed, and it can reach the SSM endpoints."
        )

    def install(self, p: dict) -> None:
        job, key = self.job, f"pkg:{p['path']}"
        platform, script = self.render(p)
        job.set_step(key, status="running", detail=f"Rendering {platform} script")
        if getattr(self, "platform", platform) != platform:
            raise RuntimeError(f"{p['path']} is a {platform} package but the instance is {self.platform}.")
        timeout = int(p["manifest"].get("timeout_minutes", 30)) * 60
        if platform == "windows":
            document = "AWS-RunPowerShellScript"
        else:
            document = "AWS-RunShellScript"

        if len(script.encode()) > SSM_INLINE_LIMIT:
            ext = "ps1" if platform == "windows" else "sh"
            stage_key = f"{RESERVED_PREFIX}runs/{job.id}/{manifest._slug(p['path'])}.{ext}"
            self.storage.write(stage_key, script.encode())
            url = self.storage.presign(stage_key, settings.presign_hours * 3600)
            if platform == "windows":
                commands = [f"Invoke-WebRequest -UseBasicParsing -Uri '{url}' -OutFile $env:TEMP\\swdeploy.ps1",
                            "& $env:TEMP\\swdeploy.ps1"]
            else:
                commands = [f"curl -fsSL '{url}' -o /tmp/swdeploy.sh", "bash /tmp/swdeploy.sh"]
            job.info(f"Script for {p['path']} staged at {stage_key}.")
        else:
            commands = [script]

        resp = self.ssm.send_command(
            InstanceIds=[job.instance_id],
            DocumentName=document,
            Comment=f"swdeploy {job.id} {p['path']}"[:100],
            TimeoutSeconds=600,
            Parameters={"commands": commands, "executionTimeout": [str(timeout)]},
        )
        cmd_id = resp["Command"]["CommandId"]
        job.info(f"SSM command {cmd_id} sent for {p['path']}.")
        job.set_step(key, detail=f"Running (SSM {cmd_id})", command_id=cmd_id)
        while True:
            try:
                self.sleep(POLL)
            except Cancelled:
                self.ssm.cancel_command(CommandId=cmd_id, InstanceIds=[job.instance_id])
                raise
            try:
                inv = self.ssm.get_command_invocation(CommandId=cmd_id, InstanceId=job.instance_id)
            except self.ssm.exceptions.InvocationDoesNotExist:
                continue
            out = (inv.get("StandardOutputContent") or "")
            err = (inv.get("StandardErrorContent") or "")
            job.set_step(key, output=out + (("\n[stderr]\n" + err) if err else ""))
            status = inv["Status"]
            if status in ("Pending", "InProgress", "Delayed"):
                continue
            if status == "Success":
                job.set_step(key, status="done", detail="Installed")
                return
            raise RuntimeError(f"Install of {p['path']} ended with {status} (exit {inv.get('ResponseCode')}).")

    def create_ami(self) -> None:
        job, req = self.job, self.job.request
        job.set_step("ami", status="running", detail="Creating image...")
        tags = self.ami_tags()
        res = self.ec2.create_image(
            InstanceId=job.instance_id,
            Name=req["ami_name"],
            Description=req.get("ami_description") or f"swdeploy {job.id}",
            NoReboot=not req.get("reboot", True),
            TagSpecifications=[{"ResourceType": "image", "Tags": tags},
                               {"ResourceType": "snapshot", "Tags": tags}],
        )
        job.ami_id = res["ImageId"]
        job.info(f"AMI {job.ami_id} requested with {len(tags)} tag(s).")
        started = time.time()
        while True:
            self.sleep(15)
            img = self.ec2.describe_images(ImageIds=[job.ami_id])["Images"]
            state = img[0]["State"] if img else "pending"
            job.set_step("ami", detail=f"{job.ami_id}: {state} ({int(time.time() - started)}s)")
            if state == "available":
                job.set_step("ami", status="done", detail=f"{job.ami_id} available")
                return
            if state in ("failed", "invalid", "error", "deregistered"):
                reason = img[0].get("StateReason", {}).get("Message", "")
                raise RuntimeError(f"AMI {job.ami_id} {state}: {reason}")
            if time.time() - started > 3 * 3600:
                raise RuntimeError(f"AMI {job.ami_id} still {state} after 3 hours.")

    def terminate(self) -> None:
        self.job.set_step("terminate", status="running")
        self.ec2.terminate_instances(InstanceIds=[self.job.instance_id])
        self.job.set_step("terminate", status="done", detail=f"{self.job.instance_id} terminating")


class SimulatedRunner(BaseRunner):
    """Walks through the same steps without touching AWS."""

    def prepare_instance(self) -> None:
        job, req = self.job, self.job.request
        job.set_step("instance", status="running")
        self.sleep(1.5)
        if req["source"] == "ami":
            job.instance_id = "i-demo" + uuid.uuid4().hex[:11]
            job.info(f"[demo] Would launch {req.get('instance_type')} from {req.get('ami_id')}.")
        job.set_step("instance", status="done", detail=f"{job.instance_id} (simulated)")

    def wait_ssm(self) -> None:
        self.job.set_step("ssm", status="running")
        self.sleep(1.5)
        self.job.set_step("ssm", status="done", detail="Online (simulated)")

    def install(self, p: dict) -> None:
        key = f"pkg:{p['path']}"
        platform, script = self.render(p)
        self.job.set_step(key, status="running", detail=f"Running {platform} script (simulated)")
        lines = [ln for ln in script.splitlines() if ln.startswith(("echo", "Write-Output"))]
        out = []
        for ln in lines:
            self.sleep(0.4)
            out.append(ln.split(" ", 1)[1].strip("'\""))
            self.job.set_step(key, output="\n".join(out))
        self.job.set_step(key, status="done", detail="Installed (simulated)",
                          output="\n".join(out) + "\n\n--- rendered script ---\n" + script)

    def create_ami(self) -> None:
        self.job.set_step("ami", status="running", detail="Creating image (simulated)")
        self.sleep(2)
        self.job.ami_id = "ami-demo" + uuid.uuid4().hex[:9]
        tags = ", ".join(f"{t['Key']}={t['Value']}" for t in self.ami_tags())
        self.job.info(f"[demo] Would create AMI '{self.job.request.get('ami_name')}' with tags: {tags}")
        self.job.set_step("ami", status="done", detail=f"{self.job.ami_id} (simulated)")

    def terminate(self) -> None:
        self.job.set_step("terminate", status="done", detail="(simulated)")
