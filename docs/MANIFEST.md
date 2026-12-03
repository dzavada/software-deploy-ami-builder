# install.yaml reference

Every package version folder in the repository holds one manifest (`install.yaml`,
`install.yml`, `manifest.yaml`, or the only `.yaml` file in the folder) next to its
installer files:

```
s3://<bucket>/<prefix>/
  2D/Nuke/15.1v3/install.yaml
  2D/Nuke/15.1v3/Nuke15.1v3-linux-x86_64.run
  3D/Maya/2025.2/install.yaml
  3D/Maya/2025.2/Autodesk_Maya_2025_2_Update_Linux_64bit.tgz
  plugins/nuke-gizmos/1.0/install.yaml
  plugins/nuke-gizmos/1.0/nuke-gizmos-1.0.zip
```

At deploy time the tool downloads the folder's files to `$PKG_DIR` on the instance
(through presigned S3 URLs) and runs the steps as root through SSM Run Command.

## Fields

| Field | Required | Description |
|---|---|---|
| `name` | yes | Display name, e.g. `Nuke` |
| `version` | yes | Quote it: `"15.1v3"` |
| `category`, `vendor`, `description` | | Informational, shown in the UI |
| `platform` | | `linux` (default, bash) or `windows` (PowerShell) |
| `files` | | Files from this folder to download. Default: every non-YAML file. In AWS mode a deploy is blocked if a listed file is missing. |
| `options` | | Values the operator can change on the Deploy screen (see below) |
| `depends_on` | | `category/package/version` paths (or package names) that must install first when selected together |
| `pre_install` | | Commands, e.g. OS packages |
| `install` | yes | Commands that do the install |
| `post_install` | | Clean-up and configuration |
| `environment` | | `NAME: value` written system-wide: `/etc/profile.d/swdeploy-*.sh` on Linux, Machine environment on Windows |
| `path` | | Directories prepended to the system `PATH` |
| `verify` | | A command whose failure fails the install |
| `timeout_minutes` | | SSM execution timeout (default 30) |

Steps can be a list (one command per item) or a single multi-line text block.
Linux scripts run with `set -eo pipefail`, so any failing command stops the
install. On Windows each step is followed by a `$LASTEXITCODE` check. For
`Start-Process` installers, use `-PassThru` and check `.ExitCode` yourself, as in
the Blender Windows sample.

## Options and placeholders

```yaml
options:
  - key: license_server          # letters, digits, underscore
    label: Foundry licence server
    default: 4101@license.studio.local
    description: optional help text
environment:
  foundry_LICENSE: "{{license_server}}"
```

`{{key}}` works in steps, `environment`, `path`, and `verify`. The built-ins are
`{{name}}`, `{{version}}`, and `{{PKG_DIR}}`. `$PKG_DIR` is also exported as an
environment variable. Validation fails if a placeholder has no matching option.

## Tips for AMI builds

- Installs must be unattended: use the vendor's silent or EULA-accept flags.
- Keep licence servers in options so one manifest serves every show and site.
- Clean up large extracted installers in `post_install` to keep the AMI small.
  `$PKG_DIR` (`/opt/swdeploy/packages/...`) keeps the downloaded installers unless
  you remove them.
- Windows AMIs that need a unique SID should be generalised (EC2Launch / Sysprep)
  before imaging. The tool doesn't do this step for you.

## Platform detection

`platform` defaults to `linux`. When it is missing, the tool treats the package as
`windows` if the version folder name contains `windows`, `win`, `win64`, `win32`,
`win10`, `win11` or `msvc` (for example `4.2.3-windows`), or if all installers are
`.exe`, `.msi`, `.msix`, `.msp`, `.ps1`, `.bat` or `.cmd`. Validation warns when it
infers the platform, when the declared platform contradicts the folder or
installers, and when Windows steps contain Linux commands (`dnf`, `tar`, `/opt/`…)
or Linux steps contain PowerShell (`Start-Process`, `msiexec`, `$env:`…). Set
`platform:` explicitly to remove the inference warning.

## Windows paths and backslashes

Inside YAML **double quotes**, a backslash starts an escape sequence. Write every backslash
in a Windows path **twice**:

```yaml
platform: windows
options:
  - key: install_dir
    default: "C:\\Program Files\\Foundry\\Nuke15.1v3"   # read as C:\Program Files\Foundry\Nuke15.1v3
```

`"C:\temp"` with a single backslash becomes `C:<TAB>emp`, and `"C:\Program Files"` is a
YAML syntax error. Validation warns about or rejects both. Inside `- |` block steps (where
PowerShell code goes), backslashes are literal, so use single ones there:

```yaml
install:
  - |
    $p = Start-Process msiexec.exe -ArgumentList '/i', "$env:PKG_DIR\setup.msi", '/qn', '/norestart' -Wait -PassThru
    if ($p.ExitCode -notin 0, 3010) { throw "msiexec exit $($p.ExitCode)" }
verify: |
  if (-not (Test-Path "{{install_dir}}\Nuke15.1.exe")) { throw "Nuke not found" }
```

`Test-Path` on its own doesn't fail a step, so wrap it in `if (-not …) { throw … }`.

When the AI assistant generates a manifest, the server sets `platform:` to the chosen
Target OS. If the answer still contains commands for the other OS, or single backslashes
in double quotes, the server asks the AI to rewrite it once.
