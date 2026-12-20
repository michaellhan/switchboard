# Switchboard worker setup for Windows (PowerShell).
#
#   irm http://<daemon>:7788/join/<CODE>?os=win | iex
#
# Safe to run again. Never prints tokens.
# Note: For full Linux sandboxing, running the Unix command inside WSL2 is also supported.
$ErrorActionPreference = 'Stop'

$Owner = if ($env:SB_REPO_OWNER) { $env:SB_REPO_OWNER } else { 'michaellhan' }
$SbDir = Join-Path $HOME 'projects\ai\switchboard'
$CfgDir = Join-Path $HOME '.switchboard'
$CfgFile = Join-Path $CfgDir 'client.json'
$DefaultHost = ($env:COMPUTERNAME.ToLower() -replace '[^a-z0-9._-]', '-')
if (-not $DefaultHost) { $DefaultHost = 'windows' }

function Say($msg) { Write-Host $msg -ForegroundColor White }

# 1. Redeem one-time join code if provided
if ($env:SB_JOIN_CODE -and $env:SB_JOIN_URL) {
  Say 'Connecting to Switchboard...'
  $wantHost = if ($env:SB_JOIN_NAME) { $env:SB_JOIN_NAME } else { $DefaultHost }
  $baseUrl = $env:SB_JOIN_URL.TrimEnd('/')
  $body = @{ host = $wantHost } | ConvertTo-Json -Compress
  $resp = Invoke-RestMethod -Method Post -Uri "$baseUrl/api/devices/join/$($env:SB_JOIN_CODE)/redeem" -ContentType 'application/json' -Body $body
  New-Item -ItemType Directory -Force -Path $CfgDir | Out-Null
  $cur = @{}
  if (Test-Path $CfgFile) {
    try { $cur = Get-Content $CfgFile -Raw | ConvertFrom-Json -AsHashtable } catch { $cur = @{} }
  }
  $hostName = if ($resp.host) { $resp.host } else { $wantHost }
  $role = if ($resp.role -in @('personal', 'server')) { $resp.role } elseif ($env:SB_JOIN_ROLE -in @('personal', 'server')) { $env:SB_JOIN_ROLE } else { 'personal' }
  $cur['url'] = $resp.url
  $cur['token'] = if ($resp.token) { $resp.token } else { '' }
  $cur['host'] = $hostName
  $cur['role'] = $role
  $cur | ConvertTo-Json -Depth 4 | Set-Content -Path $CfgFile -Encoding UTF8
  Write-Host "  saved $CfgFile as $hostName ($role)"
}

# 2. Check prerequisites (Git, Node 24+)
$hasGit = [bool](Get-Command git -ErrorAction SilentlyContinue)
if (-not $hasGit) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Say 'Installing Git...'
    winget install --id Git.Git -e --silent --accept-source-agreements --accept-package-agreements
  } else {
    Write-Warning 'Git is required. Install Git for Windows and re-run.'
    exit 1
  }
}

$nodeOk = $false
if (Get-Command node -ErrorAction SilentlyContinue) {
  $v = (node -p "process.versions.node.split('.')[0]" 2>$null)
  if ([int]$v -ge 24) { $nodeOk = $true }
}
if (-not $nodeOk) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Say 'Installing Node.js 24+...'
    winget install --id OpenJS.NodeJS -e --silent --accept-source-agreements --accept-package-agreements
    $env:PATH = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
  } else {
    Write-Warning 'Node 24+ is required. Install from https://nodejs.org and re-run.'
    exit 1
  }
}

# 3. Clone or update switchboard
$parent = Split-Path -Parent $SbDir
New-Item -ItemType Directory -Force -Path $parent | Out-Null
if (Test-Path (Join-Path $SbDir '.git')) {
  git -C $SbDir pull -q --ff-only
} elseif (Get-Command gh -ErrorAction SilentlyContinue) {
  gh repo clone "$Owner/switchboard" $SbDir
} else {
  git clone "https://github.com/$Owner/switchboard.git" $SbDir
}

# 4. Install agents if missing
if (-not (Get-Command codex -ErrorAction SilentlyContinue) -and (Get-Command npm -ErrorAction SilentlyContinue)) {
  Say 'Installing Codex CLI...'
  npm install -g --silent @openai/codex
}

# 5. Register a logon Scheduled Task and start the worker now
Say 'Registering SwitchboardWorker scheduled task...'
$nodePath = (Get-Command node).Source
$workerScript = Join-Path $SbDir 'src\worker.ts'
$action = New-ScheduledTaskAction -Execute $nodePath -Argument "--disable-warning=ExperimentalWarning `"$workerScript`"" -WorkingDirectory $SbDir
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName 'SwitchboardWorker' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'SwitchboardWorker'

Write-Host ''
Say 'Status:'
Write-Host "  ok       config saved ($CfgFile)"
Write-Host "  ok       worker started (Scheduled Task: SwitchboardWorker)"
if (Get-Command claude -ErrorAction SilentlyContinue) { Write-Host '  ok       claude installed (run: claude auth login)' } else { Write-Host '  MISSING  Claude Code: https://claude.ai/install.ps1' }
if (Get-Command codex -ErrorAction SilentlyContinue) { Write-Host '  ok       codex installed (run: codex login --device-auth)' } else { Write-Host '  MISSING  Codex: npm install -g @openai/codex' }
if (Get-Command wsl -ErrorAction SilentlyContinue) { Write-Host '  tip      WSL2 detected: you can also run the Linux/macOS join command inside WSL for full bubblewrap sandboxing.' }
