# Compatible with Windows PowerShell 5.1. Everything typed is passed in a one-shot pipe.
[CmdletBinding()]
param([string]$DataDir = $env:MANSUR_DATA_DIR)

$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application).Source
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'dist\index.html') -PathType Leaf)) {
    throw 'Build MANSUR with npm.cmd ci --ignore-scripts and npm.cmd run build first.'
}
if ($env:MANSUR_ENABLE_BRAVE_SEARCH -eq '1') {
    throw 'This launcher accepts four keys. Use the standard launcher if you also need Brave Search.'
}
if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $DataDir = Join-Path $PSScriptRoot '.mansur-data'
}
$DataDir = [IO.Path]::GetFullPath($DataDir)
Write-Host ('MANSUR profile: ' + $DataDir)
if ((Read-Host 'Continue with this profile (Y/N)') -ne 'Y') { exit 1 }

$rates = @(
    @{ Name = 'MANSUR_AZURE_STT_MAX_USD_PER_HOUR'; Label = 'Azure STT USD per hour'; Minimum = 1; Digits = 3 },
    @{ Name = 'MANSUR_AZURE_MAX_USD_PER_MILLION'; Label = 'Azure TTS USD per million characters'; Minimum = 15; Digits = 3 },
    @{ Name = 'MANSUR_ELEVEN_STT_MAX_USD_PER_HOUR'; Label = 'ElevenLabs STT USD per hour'; Minimum = 1; Digits = 3 },
    @{ Name = 'MANSUR_ELEVEN_TTS_MAX_USD_PER_MILLION'; Label = 'ElevenLabs TTS USD per million characters'; Minimum = 200; Digits = 4 }
)
$settings = @{
    MANSUR_DATA_DIR = $DataDir
    MANSUR_PASSWORD_FROM_STDIN = '1'
    MANSUR_LOCAL_PASSWORD = $null
    MANSUR_ENABLE_OPENAI = '1'
    MANSUR_ENABLE_AZURE_STT = '1'
    MANSUR_ENABLE_AZURE_TTS = '1'
    MANSUR_ENABLE_ELEVEN_STT = '1'
    MANSUR_ENABLE_ELEVEN_TTS = '1'
    MANSUR_ENABLE_TELEGRAM = '1'
}
foreach ($rate in $rates) {
    $value = [Environment]::GetEnvironmentVariable($rate.Name, 'Process')
    if ([string]::IsNullOrWhiteSpace($value)) {
        $value = Read-Host ('Approved ceiling for ' + $rate.Label + ' (use a decimal point)')
    }
    $pattern = '^\d{1,' + $rate.Digits + '}(\.\d{1,3})?$'
    if ($value -notmatch $pattern -or [double]::Parse($value, [Globalization.CultureInfo]::InvariantCulture) -lt $rate.Minimum) {
        throw ('Invalid approved ceiling for ' + $rate.Label + '.')
    }
    Write-Host ($rate.Label + ' ceiling = ' + $value)
    $settings[$rate.Name] = $value
}
if ((Read-Host 'Confirm the approved provider ceilings (Y/N)') -ne 'Y') { exit 1 }

function Write-CredentialLine([Security.SecureString]$Item) {
    $address = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Item)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($address) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($address) }
}

$secrets = [Collections.Generic.List[Security.SecureString]]::new()
$previous = @{}
$previousEncoding = $OutputEncoding
try {
    foreach ($label in @('MANSUR local password', 'OpenAI API key', 'Azure Speech key', 'ElevenLabs API key', 'Telegram bot token')) {
        $secrets.Add((Read-Host $label -AsSecureString))
    }
    foreach ($name in $settings.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $settings[$name], 'Process')
    }
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    $secrets | ForEach-Object { Write-CredentialLine $_ } | & $node (Join-Path $PSScriptRoot 'scripts\start.mjs')
    $result = $LASTEXITCODE
} finally {
    $secrets | ForEach-Object { $_.Dispose() }
    $secrets.Clear()
    $OutputEncoding = $previousEncoding
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
exit $result
