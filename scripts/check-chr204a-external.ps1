param([Parameter(Mandatory)][string]$Lab,[Parameter(Mandatory)][string]$Jdk,[Parameter(Mandatory)][string]$Xml)
$ErrorActionPreference='Stop'
$Lab=(Resolve-Path -LiteralPath $Lab).Path
$Jdk=(Resolve-Path -LiteralPath $Jdk).Path
$Xml=(Resolve-Path -LiteralPath $Xml).Path
$run=Join-Path $env:TEMP 'mspdi'
if (!$env:CHRONOS_TEST_SANDBOX -or (Test-Path $run)) { throw 'Use an exclusive sandbox' }
$java=Join-Path $Jdk 'bin/java.exe'
New-Item $run -ItemType Directory | Out-Null
Push-Location $run
try {
  $jopts=@('-Djava.awt.headless=true','-Duser.timezone=UTC',"-Djava.io.tmpdir=$run","-Duser.home=$run",'-XX:-UsePerfData')
  & (Join-Path $Jdk 'bin/javac.exe') '-J-XX:-UsePerfData' "-J-Djava.io.tmpdir=$run" "-J-Duser.home=$run" -d . "$PSScriptRoot/MspdiProbe.java"
  if($LASTEXITCODE){throw 'javac'}
  node "$PSScriptRoot/check-mspdi-external.mjs"
  if($LASTEXITCODE){throw 'generate'}
  Copy-Item -LiteralPath $Xml -Destination '10-inverse.xml'
  if ($env:CHRONOS_SERIES_XML) {Copy-Item -LiteralPath $env:CHRONOS_SERIES_XML -Destination '11-series.xml'}
  $files=Get-ChildItem -File -Filter '*.xml' | Sort-Object Name | Select-Object -ExpandProperty FullName
  if ($env:CHRONOS_MPXJ_XSD) {
    $settings = [System.Xml.XmlReaderSettings]::new()
    $settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit
    $settings.XmlResolver = $null
    $settings.Schemas.XmlResolver = $null
    $settings.ValidationType = [System.Xml.ValidationType]::Schema
    $null = $settings.Schemas.Add('http://schemas.microsoft.com/project',$env:CHRONOS_MPXJ_XSD)
    foreach ($file in $files) {
      $reader = [System.Xml.XmlReader]::Create($file,$settings)
      try { while ($reader.Read()) {} } finally { $reader.Dispose() }
    }
    Write-Output "MPXJ XSD OK $($files.Count)"
  }
  foreach($v in '1.9.3','1.9.8','mp'){
    $mode='pl'
    $cp="$run;$Lab/projectlibre-$v/projectlibre.jar;$Lab/projectlibre-$v/lib/*"
    if($v -eq 'mp'){$mode='mp'; $cp="$run;$Lab/target/dependency/*"}
    New-Item $v -ItemType Directory | Out-Null
    Push-Location $v
    try {
      & $java @jopts -cp $cp MspdiProbe $mode @files > probe.log
      if($LASTEXITCODE){throw $v}
      Write-Output $v
      Get-Content probe.log | Select-String 'ScheduleFrom=|StartDate=|FinishDate=|Fabricar|Revisar|de equipos|adicional'
      node "$PSScriptRoot/check-mspdi-external.mjs" .
      if($LASTEXITCODE){throw "diff $v"}
      node "$PSScriptRoot/check-inverse-return.mjs" "$mode-10-inverse.xml"
      if($LASTEXITCODE){throw "inverse $v"}
      if ($env:CHRONOS_SERIES_XML) {
        node "$PSScriptRoot/check-series-return.mjs" "$mode-11-series.xml"
        if($LASTEXITCODE){throw "series $v"}
      }
    } finally {Pop-Location}
  }
} finally {Pop-Location}
