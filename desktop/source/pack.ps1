$ErrorActionPreference='Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
$build='LCEDA-Agent-Desktop-win-x64'
$archive='LCEDA-Desktop-0.5.0-win-x64.zip'
$stage=Join-Path (Get-Location) ('checks/build-'+[Guid]::NewGuid())
$dir=New-Item -ItemType Directory -Path (Join-Path $stage $build) -Force
Get-ChildItem runtime -File|Where-Object Name -ne 'electron.exe'|Copy-Item -Destination $dir.FullName
Copy-Item runtime/locales -Destination $dir.FullName -Recurse
$resources=New-Item -ItemType Directory (Join-Path $dir.FullName resources)
Copy-Item runtime/resources/app -Destination $resources.FullName -Recurse
Copy-Item source/README.txt -Destination $dir.FullName
if((Get-ChildItem $dir.FullName -Recurse -File|Where-Object {$_.Name -match '\.(eprj3|jsonl|csv|xlsx|zip|env|log)$|^session.json$|^requirements.json$'})){throw 'Unexpected runtime data'}
if((Test-Path $archive) -or (Test-Path $build)){throw 'Destination exists'}
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($dir.FullName,(Join-Path $pwd $archive),[IO.Compression.CompressionLevel]::Fastest,$true)
[IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $pwd $archive),$pwd.Path)
foreach($file in Get-ChildItem -Recurse -File $dir.FullName){
 $relative=[IO.Path]::GetRelativePath($dir.FullName,$file.FullName)
 if((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath (Join-Path $build $relative)).Hash){throw $relative}
}
$hash=(Get-FileHash -LiteralPath $archive).Hash
"$hash  $archive" | Set-Content -Encoding ascii "$archive.sha256"
Get-Item $archive | Select-Object Name,Length
$hash
