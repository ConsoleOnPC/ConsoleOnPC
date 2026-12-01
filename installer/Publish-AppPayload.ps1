param(
    [Parameter(Mandatory)] [string] $PayloadDirectory,
    [string] $LicenseConfig,
    [string] $FreeUpdateConfig
)

$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $PayloadDirectory) {
    throw 'The installer payload requires an unused output directory.'
}

$project = Join-Path (Split-Path -Parent $PSScriptRoot) 'app\ConsoleCaptureStudio.csproj'
$build = Join-Path (Split-Path -Parent $PayloadDirectory) ([Guid]::NewGuid().ToString('N'))
# Keep installer obj/bin and caller-selected resources separate from ordinary developer builds.
$publish = @('publish', $project, '-c', 'Release', '--self-contained', 'true',
    '--artifacts-path', $build, '-o', $PayloadDirectory, '-p:RestoreLockedMode=true',
    '-p:DebugType=none', '-p:DebugSymbols=false', '-p:EnableSourceLink=false', '-p:PublishRepositoryUrl=false')
if ($LicenseConfig) { $publish += '-p:LicenseConfig=' + $LicenseConfig }
if ($FreeUpdateConfig) { $publish += '-p:FreeUpdateConfig=' + $FreeUpdateConfig }
& dotnet @publish
if ($LASTEXITCODE) { throw 'Desktop publish failed.' }

& dotnet run --file (Join-Path $PSScriptRoot 'Assert-AppPayloadPrivacy.cs') -- $PayloadDirectory
if ($LASTEXITCODE) { throw 'Desktop installer payload privacy validation failed.' }
