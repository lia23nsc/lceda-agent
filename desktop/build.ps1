param(
  [Parameter(Mandatory)][string]$ElectronDir,
  [Parameter(Mandatory)][string]$NodeDir
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$electron = (Resolve-Path -LiteralPath $ElectronDir).Path
$node = (Resolve-Path -LiteralPath $NodeDir).Path
$exe = Join-Path $node 'node.exe'
if ((& $exe --version) -ne 'v24.21.0') { throw 'Expected Node 24.21.0' }
if ((Get-Content -LiteralPath "$electron/version" -Raw).Trim() -ne '44.9.0') { throw 'Expected Electron 44.9.0' }
foreach ($name in 'electron.exe','LICENSE','LICENSES.chromium.html','locales') {
  if (!(Test-Path -LiteralPath "$electron/$name")) { throw "Missing Electron file $name" }
}
$out = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('lceda-build-' + [guid]::NewGuid()))
foreach ($name in 'source','checks','lucide') {
  Copy-Item -LiteralPath "$PSScriptRoot/$name" -Destination $out.FullName -Recurse
}
$rt = New-Item -ItemType Directory -Path "$out/runtime"
$app = New-Item -ItemType Directory -Path "$rt/resources/app"
$core = New-Item -ItemType Directory -Path "$app/core"
# Desktop 0.5.0 ships only files tested in the pinned core snapshot.
foreach ($line in Get-Content -LiteralPath "$PSScriptRoot/core-051b45e.sha256") {
  if ($line -notmatch '^([0-9A-F]{64})  (LICENSE|package\.json|src/[a-zA-Z0-9_/.-]+)$' -or $line.Contains('..')) { throw 'Invalid manifest' }
  $digest = $Matches[1]
  $relative = $Matches[2]
  $inputFile = if ($relative -eq 'package.json') { "$PSScriptRoot/pinned-package.txt" } else { Join-Path $repo $relative }
  if ((Get-FileHash -LiteralPath $inputFile).Hash -ne $digest) { throw "Core mismatch $relative" }
  $target = Join-Path $core $relative
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
  Copy-Item -LiteralPath $inputFile -Destination $target
}
foreach ($name in 'worker.mjs','main.cjs','preload.cjs','package.json','icon.png','Lucide-LICENSE.txt') {
  Copy-Item -LiteralPath "$PSScriptRoot/runtime/resources/app/$name" -Destination $app.FullName
}
Copy-Item -LiteralPath $exe -Destination $app.FullName
Copy-Item -LiteralPath "$node/LICENSE" -Destination "$app/NODE-LICENSE.txt"
Copy-Item -LiteralPath "$electron/locales" -Destination $rt.FullName -Recurse
Get-ChildItem -LiteralPath $electron -File | Where-Object { $_.Name -ne 'electron.exe' } | Copy-Item -Destination $rt.FullName
Copy-Item -LiteralPath "$electron/electron.exe" -Destination "$rt/LCEDA Agent.exe"
Push-Location $out.FullName
try {
  & $exe source/build.cjs
  if ($LASTEXITCODE) { throw 'UI build failed' }
  & $exe checks/route-models.mjs
  if ($LASTEXITCODE) { throw 'Provider routing failed' }
  & ./source/pack.ps1
  Write-Output $out.FullName
} finally {
  Pop-Location
}
