param(
    [ValidateSet("Release", "Debug")]
    [string]$Profile = "Release",
    [ValidateRange(1, 10)]
    [int]$Runs = 3,
    [switch]$SkipBuild,
    [string]$BaselineDist,
    [string]$BaselineGitExe,
    [string]$Output = "target/wp51-perf.txt"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$outputPath = [IO.Path]::GetFullPath($Output)
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($outputPath)) | Out-Null
Set-Content -LiteralPath $outputPath -Encoding UTF8 -Value "WP-51 perf $(Get-Date -Format o)"

function Log([string]$Line) {
    Write-Host $Line
    Add-Content -LiteralPath $outputPath -Encoding UTF8 -Value $Line
}

function Run([scriptblock]$Command, [int[]]$AllowedExit = @(0)) {
    & $Command 2>&1 | ForEach-Object { Log "$_" }
    if ($LASTEXITCODE -notin $AllowedExit) { throw "Command exited with code ${LASTEXITCODE}: $Command" }
}

function Get-GzipLength([byte[]]$Bytes) {
    $memory = [IO.MemoryStream]::new()
    try {
        $gzip = [IO.Compression.GzipStream]::new($memory, [IO.Compression.CompressionLevel]::Optimal, $true)
        try { $gzip.Write($Bytes, 0, $Bytes.Length) } finally { $gzip.Dispose() }
        return $memory.Length
    } finally { $memory.Dispose() }
}

function Measure-Vite([string]$Dist, [string]$Label, [bool]$CheckBudget) {
    $html = Get-Content -LiteralPath (Join-Path $Dist "index.html") -Raw
    $entry = [regex]::Match($html, '<script[^>]*src="/([^"]+\.js)"').Groups[1].Value
    if (-not $entry) { throw "No Vite entry in $Dist" }
    $loaded = @($entry) + @([regex]::Matches($html, 'rel="modulepreload"[^>]+href="/([^"]+\.js)"') |
        ForEach-Object { $_.Groups[1].Value })
    $initial = 0
    $initialGzip = 0
    foreach ($file in ($loaded | Select-Object -Unique)) {
        $bytes = [IO.File]::ReadAllBytes((Join-Path $Dist $file))
        $gzipSize = Get-GzipLength $bytes
        if ($file -eq $entry) {
            $entryBytes = $bytes.Length
            $entryGzip = $gzipSize
        }
        $initial += $bytes.Length
        $initialGzip += $gzipSize
    }
    $js = @(Get-ChildItem -LiteralPath (Join-Path $Dist "assets") -Filter "*.js")
    $fixture = @($js | Where-Object {
        $_.Name -match '^(long|mock)-' -or
        (Select-String -LiteralPath $_.FullName -SimpleMatch -Quiet -Pattern 'long-tool-0001', 'turn-long-1', 'agy-session-seed-1')
    })
    Log ("WP51_BUNDLE {0} entry={1} bytes gzip={2} initial={3} bytes initial_gzip={4} mock_assets={5}" -f $Label, $entryBytes, $entryGzip, $initial, $initialGzip, $fixture.Count)
    if ($CheckBudget -and ($entryBytes -gt 550000 -or $entryGzip -gt 180000 -or $fixture.Count)) {
        throw "Production entry budget or fixture isolation check failed"
    }
}

$os = (Get-CimInstance Win32_OperatingSystem).Caption
$cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name
$ram = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB
Log ("OS {0} | {1} | RAM {2:N1} GiB" -f $os, $cpu, $ram)
Run { git --version }
Run { rustc --version }
Run { node --version }

if ($BaselineDist) { Measure-Vite $BaselineDist "before" $false }
# Tauri builds the frontend and embeds those assets in the standalone executable.
$exe = Join-Path $root "target/$($Profile.ToLowerInvariant())/braid-desktop.exe"
if ($env:CARGO_TARGET_DIR) {
    $exe = Join-Path ([IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)) "$($Profile.ToLowerInvariant())/braid-desktop.exe"
}
if (-not $SkipBuild) {
    if ($Profile -eq "Debug") { Run { pnpm build --debug } } else { Run { pnpm build } }
} elseif (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "Missing previously built executable: $exe"
}
Measure-Vite (Join-Path $root "apps/desktop/dist") "after" $true
Run { node e2e/desktop-perf.mjs $exe $Runs }
$previousE2ePort = $env:BRAID_E2E_PORT
try {
    if (-not $previousE2ePort) { $env:BRAID_E2E_PORT = "1422" }
    Run { pnpm e2e performance.spec.ts }
} finally {
    $env:BRAID_E2E_PORT = $previousE2ePort
}
Run { cargo test -p braid-store --lib searches_ten_thousand_messages_under_100_ms -- --nocapture }
Run { cargo test -p braid-core --lib shutdown_closes_five_slow_sessions_concurrently -- --nocapture }
for ($i = 1; $i -le $Runs; $i++) {
    if ($BaselineGitExe) {
        Log "Git before run $i"
        # The old benchmark returns 101 when elapsed time exceeds its 2 s target.
        Run { & $BaselineGitExe --ignored --nocapture } @(0, 101)
    }
    Log "Git after run $i"
    Run { cargo test -p braid-git --test performance -- --ignored --nocapture }
}
Log "Report saved to $outputPath"
