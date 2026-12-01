param(
    [string] $Compiler = "${env:ProgramFiles(x86)}\NSIS\makensis.exe",
    [string] $LicenseConfig,
    [string] $FreeUpdateConfig,
    [switch] $Release,
    [switch] $UnsignedPilot,
    [string] $SigningThumbprint,
    [string] $SignTool,
    [string] $TimestampUrl = 'https://timestamp.digicert.com',
    [string] $ArtifactSigningDlib,
    [string] $ArtifactSigningMetadata,
    [string] $ArtifactSigningPublisher,
    [switch] $CompactOnline
)

$ErrorActionPreference = 'Stop'
if ($FreeUpdateConfig -and ($LicenseConfig -or -not $CompactOnline)) {
    throw 'Free update configuration belongs in a compact free installer.'
}
if ($UnsignedPilot -and ($Release -or -not $LicenseConfig -or $PSBoundParameters.ContainsKey('SigningThumbprint') -or
    $PSBoundParameters.ContainsKey('SignTool') -or $PSBoundParameters.ContainsKey('TimestampUrl'))) {
    throw 'The unsigned pilot requires a public license configuration and cannot use signing options.'
}
$useArtifactSigning = $PSBoundParameters.ContainsKey('ArtifactSigningDlib') -or
    $PSBoundParameters.ContainsKey('ArtifactSigningMetadata') -or $PSBoundParameters.ContainsKey('ArtifactSigningPublisher')
if ($useArtifactSigning -and -not $Release) { throw 'Artifact Signing requires -Release.' }
if ($Release) {
    if (-not $LicenseConfig) { throw 'A release requires the public license configuration.' }
    if ($useArtifactSigning) {
        if ($PSBoundParameters.ContainsKey('SigningThumbprint') -or [string]::IsNullOrWhiteSpace($ArtifactSigningPublisher) -or
            -not $ArtifactSigningDlib -or -not $ArtifactSigningMetadata) {
            throw 'Specify the Artifact Signing dlib, metadata file, and exact publisher subject without a local thumbprint.'
        }
        if (-not (Test-Path -LiteralPath $ArtifactSigningDlib -PathType Leaf) -or
            [IO.Path]::GetExtension($ArtifactSigningDlib) -ne '.dll' -or
            -not (Test-Path -LiteralPath $ArtifactSigningMetadata -PathType Leaf)) {
            throw 'The Artifact Signing dlib DLL or metadata file was not found.'
        }
        $ArtifactSigningDlib = (Resolve-Path -LiteralPath $ArtifactSigningDlib).Path
        $ArtifactSigningMetadata = (Resolve-Path -LiteralPath $ArtifactSigningMetadata).Path
        try { $metadata = Get-Content -LiteralPath $ArtifactSigningMetadata -Raw | ConvertFrom-Json }
        catch { throw 'The Artifact Signing metadata is not a readable JSON file.' }
        if ($metadata.Endpoint -isnot [string] -or $metadata.Endpoint -notmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$' -or
            $metadata.CodeSigningAccountName -isnot [string] -or [string]::IsNullOrWhiteSpace($metadata.CodeSigningAccountName) -or
            $metadata.CertificateProfileName -isnot [string] -or [string]::IsNullOrWhiteSpace($metadata.CertificateProfileName)) {
            throw 'Artifact Signing metadata requires a regional Azure signing endpoint, account, and certificate profile.'
        }
        if (-not $PSBoundParameters.ContainsKey('TimestampUrl')) { $TimestampUrl = 'https://timestamp.acs.microsoft.com' }
    } else {
        $SigningThumbprint = ($SigningThumbprint -replace '\s','').ToUpperInvariant()
        if ($SigningThumbprint -notmatch '^[0-9A-F]{40}$') { throw 'Provide the code-signing certificate thumbprint.' }
        $certificate = Get-Item -LiteralPath "Cert:\CurrentUser\My\$SigningThumbprint" -ErrorAction SilentlyContinue
        if (-not $certificate -or -not $certificate.HasPrivateKey -or $certificate.NotAfter -le (Get-Date) -or
            $certificate.NotBefore -ge (Get-Date) -or
            -not ($certificate.EnhancedKeyUsageList | Where-Object { $_.ObjectId -eq '1.3.6.1.5.5.7.3.3' })) {
            throw 'The requested current-user code-signing certificate or private key is unavailable.'
        }
    }
    if (-not $SignTool) {
        $sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
        $SignTool = (Get-ChildItem -LiteralPath $sdk -Filter signtool.exe -File -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.Directory.Name -eq 'x64' } | Sort-Object { [version]$_.Directory.Parent.Name } -Descending |
            Select-Object -First 1).FullName
    }
    if (-not $SignTool -or -not (Test-Path -LiteralPath $SignTool -PathType Leaf)) { throw 'Windows SDK SignTool was not found.' }
    $SignTool = (Resolve-Path -LiteralPath $SignTool).Path
    $uri = $null
    if (-not [uri]::TryCreate($TimestampUrl, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -ne 'https' -or
        $TimestampUrl -notmatch '^https://[A-Za-z0-9./:_-]+$') {
        throw 'Use a valid HTTPS RFC 3161 timestamp URL.'
    }
}

$assertArtifactSignature = {
    param([string] $Path, [string] $ExpectedPublisher)
    $signed = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signed.Status -ne 'Valid' -or -not $signed.TimeStamperCertificate -or
        -not [string]::Equals($signed.SignerCertificate.Subject, $ExpectedPublisher, [StringComparison]::Ordinal)) {
        throw "Valid signature, exact publisher subject, or timestamp missing for $Path."
    }
    $enhancedKeyUsage = $signed.SignerCertificate.Extensions['2.5.29.37']
    if ($enhancedKeyUsage.EnhancedKeyUsages.Value -notcontains '1.3.6.1.4.1.311.97.1.0') {
        throw "Azure Artifact Signing Public Trust certificate required for $Path."
    }
}

function Assert-ReleaseSignature([string] $Path) {
    & $SignTool verify /pa /v /tw $Path
    if ($LASTEXITCODE) { throw "Authenticode verification failed for $Path." }
    if ($useArtifactSigning) {
        & $assertArtifactSignature $Path $ArtifactSigningPublisher
        return
    }
    $signed = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signed.Status -ne 'Valid' -or $signed.SignerCertificate.Thumbprint -ne $SigningThumbprint -or -not $signed.TimeStamperCertificate) {
        throw "Expected publisher or timestamp missing for $Path."
    }
}

function Sign-ReleaseFile([string] $Path) {
    if ($useArtifactSigning) {
        & $SignTool sign /fd SHA256 /tr $TimestampUrl /td SHA256 /dlib $ArtifactSigningDlib /dmdf $ArtifactSigningMetadata $Path
    } else {
        & $SignTool sign /sha1 $SigningThumbprint /fd SHA256 /tr $TimestampUrl /td SHA256 $Path
    }
    if ($LASTEXITCODE) { throw "Authenticode signing failed for $Path." }
    Assert-ReleaseSignature $Path
}

$root = Split-Path -Parent $PSScriptRoot
$project = Join-Path $root 'app\ConsoleCaptureStudio.csproj'
$appIcon = Join-Path $root 'app\Assets\ConsoleOnPC.ico'
$version = ([xml](Get-Content -LiteralPath $project -Raw)).Project.PropertyGroup.Version
$artifacts = Join-Path $root 'artifacts'
$stage = Join-Path $artifacts ([Guid]::NewGuid().ToString('N'))
$app = Join-Path $stage 'app'
$edition = if ($Release) { '-release' } elseif ($UnsignedPilot) { '-unsigned-pilot' } elseif ($LicenseConfig) { '-licensed' } else { '' }
$package = if ($CompactOnline) { '-compact-online' } else { '' }
$installer = Join-Path $artifacts "GTA6-on-PC-PS5-Display-$version$edition$package-win-x64-setup.exe"
$stagedInstaller = Join-Path $stage (Split-Path -Leaf $installer)
$webViewName = if ($CompactOnline) { 'MicrosoftEdgeWebview2Setup.exe' } else { 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe' }
$webViewLink = if ($CompactOnline) { '2124703' } else { '2124701' }
$webViewInstaller = Join-Path $stage $webViewName
$manifest = Join-Path $stage 'UninstallFiles.nsh'
New-Item -ItemType Directory -Path $stage -Force | Out-Null

$payloadOptions = @{}
$issuerSpkiSha256 = $null
if ($LicenseConfig) {
    $configPath = (Resolve-Path -LiteralPath $LicenseConfig).Path
    $configJson = Get-Content -LiteralPath $configPath -Raw
    $config = $configJson | ConvertFrom-Json
    if (@($config.PSObject.Properties.Name | Where-Object { $_ -notin 'serviceUrl','publicKeyPem','trialPurchaseUrl' }).Count -ne 0 -or
        $config.publicKeyPem -notmatch '\A\s*-----BEGIN PUBLIC KEY-----[\r\nA-Za-z0-9+/=]+-----END PUBLIC KEY-----\s*\z') {
        throw 'The installer configuration requires serviceUrl and a PEM public key, with only trialPurchaseUrl optional.'
    }
    $service = $null
    if ($config.serviceUrl -isnot [string] -or
        -not [uri]::TryCreate($config.serviceUrl, [UriKind]::Absolute, [ref]$service) -or
        $service.Scheme -ne 'https' -or $service.UserInfo -or $service.AbsolutePath -ne '/' -or $service.Query -or $service.Fragment) {
        throw 'License service URL must be an HTTPS origin.'
    }
    if ($config.PSObject.Properties['trialPurchaseUrl']) {
        $trialPurchase = $null
        if ($config.trialPurchaseUrl -isnot [string] -or
            -not [uri]::TryCreate($config.trialPurchaseUrl, [UriKind]::Absolute, [ref]$trialPurchase) -or
            $trialPurchase.Scheme -ne 'https' -or $trialPurchase.UserInfo -or $trialPurchase.AbsolutePath -cne '/buy' -or
            $trialPurchase.Query -or $trialPurchase.Fragment) {
            throw 'Trial purchase URL must be an HTTPS /buy URL.'
        }
    }
    $spkiDer = [Convert]::FromBase64String($config.publicKeyPem -replace '-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s')
    $fingerprintHasher = [Security.Cryptography.SHA256]::Create()
    try {
        $issuerSpkiSha256 = [BitConverter]::ToString($fingerprintHasher.ComputeHash($spkiDer)).Replace('-', '')
    }
    finally { $fingerprintHasher.Dispose() }
    $embeddedConfig = Join-Path $stage 'license-public-config.json'
    $publicLicense = @{ serviceUrl = $config.serviceUrl; publicKeyPem = $config.publicKeyPem }
    if ($config.PSObject.Properties['trialPurchaseUrl']) {
        $publicLicense.trialPurchaseUrl = $config.trialPurchaseUrl
    }
    [IO.File]::WriteAllText($embeddedConfig, ($publicLicense | ConvertTo-Json -Compress))
    $payloadOptions.LicenseConfig = $embeddedConfig
}
if ($FreeUpdateConfig) {
    $updates = Get-Content -LiteralPath $FreeUpdateConfig -Raw | ConvertFrom-Json
    if ($updates.channel -cnotin 'production', 'staging' -or $updates.publicKeyPem -isnot [string] -or
        $updates.publicKeyPem -cnotmatch '\A-----BEGIN PUBLIC KEY-----\r?\n[0-9A-Za-z+/=\r\n]+-----END PUBLIC KEY-----\s*\z') {
        throw 'Supply a free release channel and an RSA public key in SubjectPublicKeyInfo PEM format.'
    }
    $embeddedUpdates = Join-Path $stage 'free-update-public-config.json'
    $publicUpdates = @{ channel = $updates.channel; publicKeyPem = $updates.publicKeyPem } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($embeddedUpdates, $publicUpdates)
    $payloadOptions.FreeUpdateConfig = $embeddedUpdates
}
& (Join-Path $PSScriptRoot 'Publish-AppPayload.ps1') -PayloadDirectory $app @payloadOptions

& curl.exe --fail --silent --show-error --location --proto '=https' --proto-redir '=https' `
    "https://go.microsoft.com/fwlink/p/?LinkId=$webViewLink" --output $webViewInstaller
if ($LASTEXITCODE) { throw "Could not download $webViewName from Microsoft." }
$signature = Get-AuthenticodeSignature -LiteralPath $webViewInstaller
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|,)\s*CN=Microsoft Corporation\s*(?:,|$)') {
    throw "The Microsoft Authenticode signature for $webViewName could not be verified."
}

$files = Get-ChildItem -LiteralPath $app -File -Recurse
$directories = Get-ChildItem -LiteralPath $app -Directory -Recurse | Sort-Object { $_.FullName.Length } -Descending
$removals = @(
    $files | ForEach-Object { '  Delete "$INSTDIR\' + $_.FullName.Substring($app.Length + 1) + '"' }
    $directories | ForEach-Object { '  RMDir "$INSTDIR\' + $_.FullName.Substring($app.Length + 1) + '"' }
)
[IO.File]::WriteAllLines($manifest, $removals)

$signingArgs = @()
if ($Release) {
    Sign-ReleaseFile (Join-Path $app 'ConsoleCaptureStudio.exe')
    Sign-ReleaseFile (Join-Path $app 'ConsoleCaptureStudio.dll')
    $signingArgs = @("/DSignToolPath=$SignTool", "/DTimestampUrl=$TimestampUrl")
    if ($useArtifactSigning) {
        $verifier = Join-Path $stage 'AssertArtifactSignature.ps1'
        $publisher = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($ArtifactSigningPublisher))
        Set-Content -LiteralPath $verifier -Encoding UTF8 -Value @"
param([string] `$Path)
`$ErrorActionPreference = 'Stop'
& {
$assertArtifactSignature
} `$Path ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('$publisher')))
"@
        $powerShell = Join-Path $PSHOME 'powershell.exe'
        if (-not (Test-Path -LiteralPath $powerShell -PathType Leaf)) { $powerShell = Join-Path $PSHOME 'pwsh.exe' }
        $signingArgs += @("/DArtifactSigningDlib=$ArtifactSigningDlib", "/DArtifactSigningMetadata=$ArtifactSigningMetadata",
            "/DArtifactVerifier=$verifier", "/DArtifactVerifierShell=$powerShell")
    } else {
        $signingArgs += "/DSigner=$SigningThumbprint"
    }
}
$packageArgs = @()
if ($CompactOnline) { $packageArgs += '/DCompactOnline=1' }
& $Compiler "/DVersion=$version" "/DAppPath=$app" "/DInstallerPath=$stagedInstaller" "/DWebViewInstaller=$webViewInstaller" "/DUninstallManifest=$manifest" "/DAppIcon=$appIcon" @signingArgs @packageArgs (Join-Path $PSScriptRoot 'setup.nsi')
if ($LASTEXITCODE) { throw 'Installer build failed.' }
if ($Release) { Sign-ReleaseFile $stagedInstaller }
if ($UnsignedPilot) {
    $digest = (Get-FileHash -LiteralPath $stagedInstaller -Algorithm SHA256).Hash.ToLowerInvariant()
    $baseName = [IO.Path]::GetFileNameWithoutExtension($installer)
    $installer = Join-Path $artifacts "$baseName-$digest.exe"
    if ((Test-Path -LiteralPath $installer) -and (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $digest) {
        throw 'An installer already exists at the digest-addressed path with different bytes.'
    }
    if (-not (Test-Path -LiteralPath $installer)) { Move-Item -LiteralPath $stagedInstaller -Destination $installer }
    Write-Host "Installer: $installer"
    Write-Host "SHA-256: $($digest.ToUpperInvariant())"
} else {
    Move-Item -LiteralPath $stagedInstaller -Destination $installer -Force
}
Get-Item -LiteralPath $installer | Select-Object FullName, Length
Get-FileHash -LiteralPath $installer -Algorithm SHA256
if ($issuerSpkiSha256) { Write-Host "Installer issuer public SPKI SHA-256: $issuerSpkiSha256" }
