$ErrorActionPreference = 'Stop'

Push-Location (Join-Path $PSScriptRoot '..')
try {
    pnpm check
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
