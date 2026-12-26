param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Unit', 'Build', 'E2E', 'E2EV1', 'E2EPro', 'E2EManagement', 'E2EPhase4', 'E2EPhase5A', 'E2E203', 'E2E203R', 'E2E204A', 'Bench204A', 'External204A','E2E204B','Bench204B','E2E204C','E2E205A','E2E205B','E2E205C','E2E206A','E2E206B','E2E206C')]
  [string]$Check,
  [string]$Browser,
  [string]$Lab, [string]$Jdk, [string]$Xml,
  [string]$Pattern
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$parent = (Resolve-Path -LiteralPath (Split-Path -Parent $repo)).Path
$run = Join-Path $parent ('chronos-v2-check-' + [guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $run) { throw 'La carpeta aislada ya existe.' }
New-Item -ItemType Directory -Path $run | Out-Null
$paths = @{
  CHRONOS_TEST_SANDBOX = 'unit'; CHRONOS_E2E_OUTPUT = 'e2e'
  CHRONOS_DATA_DIR = 'e2e/data'; CHRONOS_DB_PATH = 'e2e/data/chronos.sqlite'
  CHRONOS_BACKUP_DIR = 'e2e/backups'; CHRONOS_RUNTIME_FILE = 'e2e/runtime/chronos.runtime.json'
  TEMP = 'tmp'; TMP = 'tmp'; TMPDIR = 'tmp'; npm_config_cache = 'npm-cache'
  NODE_COMPILE_CACHE = 'node-cache'; CHRONOS_E2E_PROFILES = 'e2e/profiles'; CHRONOS_E2E_DOWNLOADS = 'e2e/downloads'
}
$original = @{}
$cache = [IO.Path]::GetFullPath((Join-Path $repo '.angular/cache'))
foreach ($directory in @((Join-Path $repo '.angular'), $cache, (Join-Path $repo 'dist'), (Join-Path $repo 'dist-server'))) {
  if ((Test-Path -LiteralPath $directory) -and ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "La ruta de compilación es un enlace: $directory"
  }
}

Push-Location -LiteralPath $repo
try {
  foreach ($key in $paths.Keys) {
    $target = [IO.Path]::GetFullPath((Join-Path $run $paths[$key]))
    if (!$target.StartsWith($run + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw "$key fuera del aislamiento." }
    $original[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
    [Environment]::SetEnvironmentVariable($key, $target, 'Process')
  }
  New-Item -ItemType Directory -Path $env:TEMP | Out-Null
  $original['CHRONOS_E2E_BROWSER'] = $env:CHRONOS_E2E_BROWSER
  $original['npm_config_offline'] = $env:npm_config_offline
  $original['npm_config_update_notifier'] = $env:npm_config_update_notifier
  $env:npm_config_offline = 'true'
  $env:npm_config_update_notifier = 'false'
  if ($Browser) { $env:CHRONOS_E2E_BROWSER = (Resolve-Path -LiteralPath $Browser).Path }
  $probe = 'const o=require("node:os"),p=require("node:path"),r=p.resolve(process.argv[2]);for(const k of process.argv.slice(3)){const v=process.env[k];if(!v||!p.isAbsolute(v)||!p.resolve(v).toLowerCase().startsWith(r.toLowerCase()+p.sep))process.exit(2)}if(o.tmpdir()!==process.env.TEMP)process.exit(3)'
  $probe | & node - $run @($paths.Keys)
  if ($LASTEXITCODE) { throw 'La sonda de aislamiento del proceso hijo falló.' }
  Write-Output "Rutas efectivas verificadas en $run"
  Write-Output "Caché Angular del worktree: $cache"
  switch ($Check) {
    'Unit' {
      if ($Pattern) { & npm test -- $Pattern }
      else { & npm test }
    }
    'Build' {
      & npm run typecheck
      if ($LASTEXITCODE) { throw 'Falló typecheck.' }
      & npm run build
    }
    'E2E' { & node scripts/check-v2-e2e.mjs }
    'E2EV1' { & node scripts/check-v12-e2e.mjs }
    'E2EPro' { & node scripts/check-professional-e2e.mjs }
    'E2EManagement' { & node scripts/check-management-e2e.mjs }
    'E2EPhase4' { & node scripts/check-phase4-e2e.mjs }
    'E2E203' { & node scripts/check-chr203-e2e.mjs }
    'E2E204B' { & node scripts/check-chr204b-e2e.mjs }
    'E2E204C' { & node scripts/check-chr204c-e2e.mjs }
    'E2E205A' { & node scripts/check-chr205a-e2e.mjs }
    'E2E205B' { & node scripts/check-chr205b-e2e.mjs }
    'E2E205C' { & node scripts/check-chr205c-e2e.mjs }
    'E2E206A' { & node scripts/check-chr206a-e2e.mjs }
    'E2E206B' { & node scripts/check-chr206b-e2e.mjs }
    'E2E206C' { & node scripts/check-chr206c-e2e.mjs }
    'Bench204B' { & node --expose-gc scripts/bench-chr204b.mjs }
    'E2E204A' { & node scripts/check-chr204a-e2e.mjs }
    'External204A' { & ./scripts/check-chr204a-external.ps1 -Lab $Lab -Jdk $Jdk -Xml $Xml }
    'Bench204A' { & node --expose-gc scripts/bench-chr204a.mjs }
    'E2E203R' { & node scripts/check-chr203r-e2e.mjs }
    'E2EPhase5A' { & node scripts/check-phase5a-e2e.mjs }
  }
  if ($LASTEXITCODE) { throw "$Check terminó con código $LASTEXITCODE" }
} finally {
  foreach ($key in $original.Keys) { [Environment]::SetEnvironmentVariable($key, $original[$key], 'Process') }
  Pop-Location
}
