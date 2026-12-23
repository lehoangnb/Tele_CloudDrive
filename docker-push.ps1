# Builds the Docker image and pushes it to the private registry under a single tag: release.
#   powershell -ExecutionPolicy Bypass -File docker-push.ps1
#   powershell -ExecutionPolicy Bypass -File docker-push.ps1 -NoCache
param(
  [string]$Registry = '192.168.0.220:5999',
  [string]$Name = 'clouddrive',
  [string]$Platform = 'linux/amd64',
  [switch]$NoCache
)
$ErrorActionPreference = 'Stop'
$image = "$Registry/${Name}:release"

function Stop-Release([string]$Message) {
  Write-Host "`n  $Message" -ForegroundColor Red
  exit 1
}

Push-Location $PSScriptRoot
try {
  docker version --format '{{.Server.Version}}' | Out-Null
  if ($LASTEXITCODE) { Stop-Release 'Docker is not running.' }

  $version = (Get-Content package.json -Raw | ConvertFrom-Json).version
  # With only one tag, these labels are what tells one release from another.
  $commit = git rev-parse --short HEAD
  if (git status --porcelain) {
    $commit += '-dirty'
    Write-Host '  Note: uncommitted changes are included in this image.' -ForegroundColor Yellow
  }

  Write-Host "`n  Building $image  ($version, $commit)`n" -ForegroundColor Cyan
  $options = @(
    '--pull', '--platform', $Platform, '--tag', $image,
    # Without this the registry also gets an extra untagged entry next to the image.
    '--provenance=false',
    '--label', "org.opencontainers.image.version=$version",
    '--label', "org.opencontainers.image.revision=$commit"
  )
  if ($NoCache) { $options += '--no-cache' }
  docker build @options .
  if ($LASTEXITCODE) { Stop-Release 'Build failed. Nothing was pushed.' }

  Write-Host "`n  Pushing $image`n" -ForegroundColor Cyan
  docker push $image
  if ($LASTEXITCODE) { Stop-Release "Push failed. If the registry asks for a sign-in, run: docker login $Registry" }

  Write-Host "`n  Done: $image  ($version, $commit)" -ForegroundColor Green
  Write-Host '  Update the server with: docker compose pull; docker compose up -d'
} finally {
  Pop-Location
}
