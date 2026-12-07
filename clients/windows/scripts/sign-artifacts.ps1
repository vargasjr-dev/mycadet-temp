[CmdletBinding(DefaultParameterSetName = "Payload")]
param(
  [Parameter(Mandatory, ParameterSetName = "Payload")][string]$AppOutDir,
  [Parameter(Mandatory, ParameterSetName = "Installer")][string]$File
)

$ErrorActionPreference = "Stop"
Import-Module ArtifactSigning -RequiredVersion 0.1.22

$timestamp = $env:WINDOWS_SIGNING_TIMESTAMP_URL
if (-not $timestamp) { $timestamp = "http://timestamp.digicert.com" }
$signing = @{
  Endpoint = $env:AZURE_TRUSTED_SIGNING_ENDPOINT
  CodeSigningAccountName = $env:AZURE_TRUSTED_SIGNING_ACCOUNT
  CertificateProfileName = $env:AZURE_TRUSTED_SIGNING_PROFILE
  FileDigest = "SHA256"
  TimestampRfc3161 = $timestamp
  TimestampDigest = "SHA256"
}

if ($File) {
  $signing.Files = (Resolve-Path -LiteralPath $File).ProviderPath
  Invoke-ArtifactSigning @signing
  $signature = Get-AuthenticodeSignature -LiteralPath $File
  if ($signature.Status -ne "Valid") {
    throw "Invalid signature on ${File}: $($signature.Status)"
  }
  $publisher = $signature.SignerCertificate.GetNameInfo("SimpleName", $false)
  if ($publisher -cne $env:WINDOWS_SIGNING_PUBLISHER_NAME) {
    throw "Unexpected publisher on ${File}: $publisher"
  }
  return
}

$manifest = Get-Content "dist/signing-manifest-$env:ELECTRON_TARGET_ARCH.json" -Raw | ConvertFrom-Json
$paths = @($manifest.files | ForEach-Object { $_.path.Replace("/", "\") })
if ($paths.Count -eq 0) { throw "Signing manifest contains no payload files" }

# The Microsoft module resolves catalog entries relative to the catalog.
$catalog = Join-Path $AppOutDir "signing-$([guid]::NewGuid()).txt"
try {
  Set-Content -LiteralPath $catalog -Value $paths -Encoding utf8
  $signing.FilesCatalog = $catalog
  $signing.BatchSize = 8000
  $signing.MaxConcurrency = 4
  Write-Host "Signing $($paths.Count) packaged Windows binaries"
  Invoke-ArtifactSigning @signing
} finally {
  Remove-Item -LiteralPath $catalog -ErrorAction SilentlyContinue
}
