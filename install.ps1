param(
  [string]$Version = $(if ($env:SATURN_VERSION) { $env:SATURN_VERSION } else { 'latest' }),
  [string]$NpmPackage = $(if ($env:SATURN_NPM_PACKAGE) { $env:SATURN_NPM_PACKAGE } else { '@saturn-universe/cli' }),
  [string]$DockerRegistry = $(if ($env:SATURN_DOCKER_REGISTRY) { $env:SATURN_DOCKER_REGISTRY } else { 'ghcr.io/saturn-universe/saturn' }),
  [string]$DockerTag = $(if ($env:SATURN_DOCKER_TAG) { $env:SATURN_DOCKER_TAG } else { 'latest' }),
  [switch]$DockerBuild,
  [switch]$NoCli,
  [switch]$NoDocker
)

$ErrorActionPreference = 'Stop'

function Require-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "$Name is required."
  }
}

if (-not $NoCli) {
  Require-Command 'node'
  Require-Command 'npm'
  $nodeMajor = [int](& node -p 'process.versions.node.split(".")[0]')
  if ($nodeMajor -lt 26) { throw 'Node.js 26 or newer is required.' }
  $npmSpec = $NpmPackage
  if ($NpmPackage -notmatch '^(?:\.{0,2}[\\/]|[A-Za-z]:[\\/]|/|https?://|file:)') {
    $npmSpec = "$NpmPackage@$Version"
  }
  Write-Host "Installing $npmSpec ..."
  & npm install --global $npmSpec
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if (-not $NoDocker) {
  Require-Command 'docker'
  if ($DockerBuild) {
    if (-not (Test-Path 'docker/sandboxes/Dockerfile')) { throw 'Run -DockerBuild from the Saturn repository root.' }
    & docker build -t "saturn-sandbox:$DockerTag" 'docker/sandboxes'
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } else {
    $prefix = if ($DockerRegistry.Trim()) { "$($DockerRegistry.TrimEnd('/'))/saturn-sandbox" } else { 'saturn-sandbox' }
    $image = "${prefix}:$DockerTag"
    Write-Host "Pulling $image ..."
    & docker pull $image
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
}

Write-Host "Saturn installation complete. Run 'saturn provider add' and then 'saturn'."
