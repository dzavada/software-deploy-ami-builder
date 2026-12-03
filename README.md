# Software Deploy & AMI Builder

A web tool for installing software from an S3 software repository onto an EC2
instance. When the install finishes, you can leave the instance as it is or turn it
into a tagged AMI.

It was originally built for VFX software (Nuke, Maya, Blender, plugins and so on),
which is why the sample repository uses those packages. It is not limited to them:
any software that can be installed from the command line, on Linux (bash) or
Windows (PowerShell), can be packaged and deployed with this tool. That covers
compilers, databases, license servers, render managers, monitoring agents and
in-house tools.

![Deploy page: target settings and the software catalog with four packages selected](docs/images/deploy.png)

## Features

- **Catalog**: reads `category/package/version/` folders from S3 (for example `2D/`,
  `3D/`, `plugins/`) and shows each version with its manifest status.
- **Deploy**: launches a build instance from an AMI, or uses an existing instance. It
  installs the selected packages in dependency order through SSM Run Command, with
  live per-step output.
- **On completion**: either leave the instance running or create an AMI, with your
  tags on the image and its snapshots. You can also reboot before imaging and
  terminate the build instance afterwards.
- **Repository**: upload installers and YAML files (drag and drop), create packages
  from a template, and edit, validate and preview the rendered install script.
- **Bundles**: named sets of packages, such as "2D/3D Artist Workstation", with
  preset option values. Create them in the Repository tab with **+ Bundle**. They are
  stored in the repository as `_bundles/<id>.yaml`. On the Deploy page, **Add to
  build** selects every package in the bundle at once.
- **Deploy layout**: Target sits at the top. Below it are tabs: **Software**
  (bundles and the collapsible catalog), one tab per selected package (its
  options, in install order), and **On completion**.
- **Linux and Windows separation**: each package's `install.yaml` declares
  `platform: linux|windows`. The Deploy page has a **Target OS** switch, set
  automatically from the AMI or instance you pick. The catalog and bundles show only
  packages for that OS, and switching OS removes packages that don't match. The
  Repository tree has an All / Linux / Windows filter and platform badges. New
  packages start from a bash or a PowerShell template. In AWS mode, a deployment is
  refused when the packages don't match the target's OS. Keep both builds of a
  version in separate folders, for example `4.2.3` and `4.2.3-windows`.
  A YAML without `platform:` is treated as Windows when the folder name says so
  (`-windows`, `win64`, …) or the installers are `.exe`/`.msi`. Validation warns
  when a Windows package contains Linux commands, or the other way round. The AI
  assistant has a **Target OS** setting, filled in from the YAML, the folder, the
  installers, or the Deploy Target OS. It writes Windows manifests in PowerShell with
  exit-code checks. On the Deploy page, packages that exist only for the other OS
  offer **Create Windows version**, which makes a `<version>-windows` folder from
  the Windows template.
- **Auto-refresh**: the catalog is checked for changes when you switch tabs,
  when the window regains focus, and every 30 seconds, and reloads only when
  something changed. AWS lists are re-scanned when the AWS tab is opened and
  they are more than 2 minutes old.
- **AWS explorer**: a region picker in the top bar, plus an **AWS** tab that scans the
  account. It lists S3 buckets (with their region; one click sets the repository),
  AMIs (owned by you, shared with you, or a public/Marketplace search with presets
  for Rocky, RHEL, Amazon Linux, Ubuntu and Windows), and EC2 instances with their
  SSM status. The deploy form and Settings have **Browse…** pickers that use the
  same lists.
- **AI assistant**: Claude, OpenAI, Gemini, or **Amazon Bedrock** generates or fixes
  `install.yaml`. Bedrock uses your AWS credentials, and the model dropdown lists
  every text model in your Bedrock region from every provider (Amazon Nova, Anthropic
  Claude, Meta Llama, Mistral, DeepSeek, OpenAI, Qwen and others), grouped by
  provider. It includes on-demand models, inference profiles and your own application
  profiles. Legacy models are marked; image, video, embedding and rerank models are
  left out because they can't write YAML. The assistant sees
  the folder's file names and your current YAML. The default provider and model are
  set under **Settings → AI assistant**. Choosing a different one in the editor also
  makes it the new default. A Markdown fence around the YAML in an answer is removed
  automatically.
- **Retry**: a failed or cancelled job has **Edit YAML** (opens the package that
  failed) and **Retry…** buttons. Retry reads the latest saved YAML. It can resume
  on the same instance and skip packages that already installed, start over, or load
  the job into the deploy form.

### Repository and install.yaml editor

Browse the repository tree, upload installers, edit and validate a package's
`install.yaml`, and ask the AI assistant to write or fix it.

![Repository tab: package tree, install.yaml editor and AI assistant](docs/images/repository.png)

### Deployment jobs

Each deployment shows its steps live, with the output of every install script.

![Jobs tab: a running deployment with completed steps and install output](docs/images/jobs.png)

## Quick start

```bash
./run.sh            # creates .venv, installs requirements, serves http://127.0.0.1:8765
```

The server reloads itself when the Python code in `app/` changes, and keeps the
terminal's environment, including AWS credentials. Set `SWDEPLOY_RELOAD=0` to turn
that off. A reload interrupts a running deployment. If the server is running older
code than what's on disk, the page shows a banner asking you to restart it.

The tool starts in **Local demo** mode. The repository is `sample_repo/` and deploys
are simulated, so you can try everything without AWS. To use AWS, open **Settings**,
choose *AWS*, set the region and bucket, then use **Test connection**. You can also
copy `.env.example` to `.env`.

## AWS prerequisites

1. **Credentials for the tool**: the standard boto3 chain (`aws configure`,
   `AWS_PROFILE`, SSO and so on). Minimum permissions are in
   [docs/iam/operator-policy.json](docs/iam/operator-policy.json). Replace the
   bucket name, and change the role name if you use a different one. The policy
   includes the read-only discovery permissions and the Bedrock permissions; drop
   those statements if you don't need them.
2. **Build instance profile**: a role trusted by EC2
   ([trust policy](docs/iam/build-instance-trust.json)) with the
   `AmazonSSMManagedInstanceCore` managed policy. The role needs no S3 access,
   because installers are fetched through presigned URLs.
3. **Base AMI with the SSM agent**: Amazon Linux, Windows and most Rocky/RHEL
   marketplace AMIs include it. The instance needs outbound HTTPS to S3 and the SSM
   endpoints, through a NAT or VPC endpoints.

## How a deployment runs

1. `RunInstances` from the base AMI (IMDSv2, optional subnet/SGs/key/volume size), or
   start/check the existing instance.
2. Wait until the instance is `Online` in Systems Manager (up to 20 minutes).
3. For each package: render the bash or PowerShell script from `install.yaml` with
   presigned download URLs, then run it with `AWS-RunShellScript` /
   `AWS-RunPowerShellScript`. Scripts over 48 KB are staged under
   `_swdeploy/runs/` in the bucket.
4. If requested: `CreateImage` with tags on the image and snapshots (`Name`,
   `swdeploy:job` and `swdeploy:packages` are added automatically). The tool waits
   until the image is `available`, then optionally terminates the instance.

Cancelling a job cancels the running SSM command and leaves the instance for
inspection. Job history is kept in `data/jobs/`.

See [docs/MANIFEST.md](docs/MANIFEST.md) for the `install.yaml` format, and
`sample_repo/` for Nuke, Maya, Blender (Linux and Windows) and a plugin example.

## Notes

- The server has **no login**. It binds to `127.0.0.1` by default. Put it behind
  authentication before exposing it to a network.
- Bedrock calls go through the Converse API, so any Bedrock text model works. Enable
  model access in the Bedrock console first. Newer models are often listed only as
  inference profiles (for example `us.anthropic...`); pick that entry.
- AI keys entered in the UI stay in memory only. Use `.env` for keys that should
  survive a restart.
- Uploads pass through the server to S3 (multipart for large installers).
- The sample manifests use the vendors' documented silent-install methods, but
  test them against your exact installer builds and OS image before relying on
  them.
