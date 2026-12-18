#!/usr/bin/env pwsh

# Starts a freshly built Windows Conductor image against the runner's Docker
# Engine, through the same named pipe a Windows install mounts, and fails
# unless Conductor passes its startup Docker ping and answers /health.
# docker-build-win.ps1 runs it before the image is saved or pushed: 0.14.8 and
# 0.14.9 shipped a Conductor whose every Docker request failed on Windows
# (Node 24.24.0 against its named-pipe agent), which no Linux job can see.

param (
  [Parameter(Mandatory = $true)]
  [string]$Image,

  [int]$TimeoutSeconds = 120
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$PIPE = '\\.\pipe\docker_engine'
$READY_LINE = 'Docker plugin registered successfully'
$NOT_READY_LINE = 'Docker daemon not ready at startup'
$STARTED_LINE = 'Gluesync Conductor server started on port'

$jobId = if ($env:CI_JOB_ID) { $env:CI_JOB_ID } else { [guid]::NewGuid().ToString('N').Substring(0, 8) }
$name = "conductor-smoke-$jobId"

function Get-ContainerLog {
  # Conductor logs to stdout and warns on stderr; docker logs writes both. Before
  # pwsh 7.2 a native stderr line under 'Stop' throws, so not here
  $ErrorActionPreference = 'Continue'
  return (docker logs $name 2>&1 | Out-String)
}

function Get-ContainerState {
  $state = docker inspect --format '{{.State.Status}} {{.RestartCount}}' $name
  if ($LASTEXITCODE -ne 0) { throw "❌ Cannot inspect the smoke container $name" }
  return $state.Trim()
}

function Test-Health {
  param([string] $Address)

  # The image sets SSL_ENABLED=true and, with no certificate here, serves plain
  # HTTP; a browser-like User-Agent (PowerShell's says Mozilla) from outside the
  # container is redirected to HTTPS, so send another and follow no redirect
  try {
    $reply = Invoke-WebRequest -Uri "http://${Address}:1717/health" -UseBasicParsing -TimeoutSec 5 `
      -UserAgent 'gluesync-conductor-smoke-test' -MaximumRedirection 0
    return $reply.StatusCode -eq 200
  }
  catch {
    return $false
  }
}

Write-Host "Smoke test of $Image as $name"

# No restart policy: a crash shows as an exited container, not as a loop.
# The image's own environment (DOCKER_HOST=npipe://...) is kept as shipped.
docker run --detach --name $name --volume "${PIPE}:${PIPE}" $Image | Out-Null
if ($LASTEXITCODE -ne 0) { throw "❌ Cannot start the smoke container from $Image" }

try {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $passed = $false

  while ((Get-Date) -lt $deadline) {
    $state = Get-ContainerState
    if (-not $state.StartsWith('running')) {
      throw "❌ Conductor stopped during startup (state: $state)"
    }

    $log = Get-ContainerLog
    if ($log.Contains($NOT_READY_LINE)) {
      throw "❌ Conductor could not reach the Docker Engine through $PIPE"
    }

    if ($log.Contains($READY_LINE) -and $log.Contains($STARTED_LINE)) {
      $address = (docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' $name).Trim()
      if ($address -and (Test-Health -Address $address)) {
        $passed = $true
        break
      }
    }

    Start-Sleep -Seconds 2
  }

  if (-not $passed) {
    throw "❌ Conductor did not pass its Docker ping and answer /health within $TimeoutSeconds s"
  }

  Write-Host "✅ Conductor reached the Docker Engine through $PIPE and answered /health"
}
catch {
  Write-Host '--- smoke container log ---'
  Write-Host (Get-ContainerLog)
  Write-Host '---------------------------'
  throw
}
finally {
  $ErrorActionPreference = 'Continue'
  docker rm --force $name 2>&1 | Out-Null
}
