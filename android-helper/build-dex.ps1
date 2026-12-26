param(
    [string]$JavaHome = $env:JAVA_HOME,
    [string]$AndroidSdk = $(if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { $env:ANDROID_SDK_ROOT }),
    [int]$ApiLevel = 0,
    [int]$MinApi = 30,
    [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"

function Publish-Artifact {
    param([string]$Source, [string]$Destination)
    if ([System.IO.File]::Exists($Destination)) {
        [System.IO.File]::Replace($Source, $Destination, [NullString]::Value)
    } else {
        [System.IO.File]::Move($Source, $Destination)
    }
}

function Resolve-Tool {
    param(
        [string]$Name,
        [string]$SearchDir
    )
    if ($SearchDir) {
        $candidate = Join-Path $SearchDir $Name
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }
    return $null
}

$javacBin = Resolve-Tool -Name "javac.exe" -SearchDir $(if ($JavaHome) { Join-Path $JavaHome "bin" } else { "" })
if (-not $javacBin) {
    throw "JDK 17+ 'javac' not found. Install JDK 17+ and set JAVA_HOME or add javac to PATH."
}

$javacVersionOutput = & $javacBin -version 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "Failed to run '$javacBin -version': $javacVersionOutput"
}
if ($javacVersionOutput -notmatch 'javac\s+(\d+)') {
    throw "Could not parse javac version from: $javacVersionOutput"
}
$majorJava = [int]$Matches[1]
if ($majorJava -lt 17) {
    throw "JDK 17 or newer is required (detected javac $majorJava at '$javacBin')."
}

if (-not $AndroidSdk -or -not (Test-Path -LiteralPath $AndroidSdk -PathType Container)) {
    throw "Android SDK not found. Set ANDROID_HOME / ANDROID_SDK_ROOT or pass -AndroidSdk <path>."
}

$platformsDir = Join-Path $AndroidSdk "platforms"
if (-not (Test-Path -LiteralPath $platformsDir -PathType Container)) {
    throw "Android SDK platforms directory not found at '$platformsDir'."
}

$selectedAndroidJar = $null
if ($ApiLevel -gt 0) {
    $candidateJar = Join-Path $platformsDir "android-$ApiLevel\android.jar"
    if (-not (Test-Path -LiteralPath $candidateJar -PathType Leaf)) {
        throw "Requested android.jar not found at '$candidateJar'."
    }
    $selectedAndroidJar = $candidateJar
} else {
    $platformDirs = Get-ChildItem -LiteralPath $platformsDir -Directory |
        Where-Object { $_.Name -match '^android-(\d+)$' } |
        ForEach-Object {
            [PSCustomObject]@{
                Api = [int]$Matches[1]
                Jar = Join-Path $_.FullName "android.jar"
            }
        } |
        Where-Object { $_.Api -ge $MinApi -and (Test-Path -LiteralPath $_.Jar -PathType Leaf) } |
        Sort-Object -Property Api -Descending

    if (-not $platformDirs) {
        throw "No Android platform android.jar with API >= $MinApi found under '$platformsDir'."
    }
    $ApiLevel = $platformDirs[0].Api
    $selectedAndroidJar = $platformDirs[0].Jar
}

$buildToolsDir = Join-Path $AndroidSdk "build-tools"
if (-not (Test-Path -LiteralPath $buildToolsDir -PathType Container)) {
    throw "Android SDK build-tools directory not found at '$buildToolsDir'."
}

$d8Candidates = Get-ChildItem -LiteralPath $buildToolsDir -Directory |
    Sort-Object -Property @{
        Expression = {
            $version = $null
            if ([version]::TryParse(($_.Name -split '-', 2)[0], [ref]$version)) {
                $version
            } else {
                [version]"0.0"
            }
        }
    }, @{ Expression = { $_.Name -notmatch '-' } }, Name -Descending |
    ForEach-Object {
        $bat = Join-Path $_.FullName "d8.bat"
        $noExt = Join-Path $_.FullName "d8"
        if (Test-Path -LiteralPath $bat -PathType Leaf) { $bat }
        elseif (Test-Path -LiteralPath $noExt -PathType Leaf) { $noExt }
    }

$d8Bin = $d8Candidates | Select-Object -First 1
if (-not $d8Bin) {
    throw "Android 'd8' tool not found under '$buildToolsDir'. Install Android SDK Build-Tools."
}

if (-not $OutDir) {
    if ($env:PALMO_DATA_DIR -and $env:PALMO_DATA_DIR.Trim()) {
        $OutDir = Join-Path $env:PALMO_DATA_DIR.Trim() "bin"
    } elseif ($env:LOCALAPPDATA -and $env:LOCALAPPDATA.Trim()) {
        $OutDir = Join-Path (Join-Path $env:LOCALAPPDATA.Trim() "palmo") "bin"
    } else {
        $OutDir = Join-Path (Join-Path (Join-Path $HOME "AppData") "Local\palmo") "bin"
    }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$sourceFile = Join-Path $scriptDir "src\dev\palmo\UiDaemon.java"
if (-not (Test-Path -LiteralPath $sourceFile -PathType Leaf)) {
    throw "Source file not found: '$sourceFile'."
}

$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("palmo-ui-daemon-build-" + [System.Guid]::NewGuid().ToString("N"))
$classesDir = Join-Path $tempRoot "classes"
$dexDir = Join-Path $tempRoot "dex"
$OutDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutDir)
$tempId = [System.Guid]::NewGuid().ToString("N")
$tempDex = Join-Path $OutDir "palmo-ui-daemon.dex.$tempId.tmp"
$tempSha = Join-Path $OutDir "palmo-ui-daemon.dex.sha256.$tempId.tmp"

try {
    New-Item -ItemType Directory -Path $classesDir, $dexDir -Force | Out-Null
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null

    Write-Host "Compiling UiDaemon.java with javac $majorJava (android-$ApiLevel)..."
    & $javacBin --release 11 -Xlint:deprecation -encoding UTF-8 -cp $selectedAndroidJar -d $classesDir $sourceFile
    if ($LASTEXITCODE -ne 0) {
        throw "javac failed with exit code $LASTEXITCODE."
    }

    $classFiles = Get-ChildItem -LiteralPath $classesDir -Recurse -Filter "*.class" | ForEach-Object { $_.FullName }
    if (-not $classFiles) {
        throw "No .class files produced by javac."
    }

    Write-Host "Dexing with $d8Bin (min-api $MinApi)..."
    & $d8Bin --min-api $MinApi --lib $selectedAndroidJar --output $dexDir $classFiles
    if ($LASTEXITCODE -ne 0) {
        throw "d8 failed with exit code $LASTEXITCODE."
    }

    $builtDex = Join-Path $dexDir "classes.dex"
    if (-not (Test-Path -LiteralPath $builtDex -PathType Leaf)) {
        throw "d8 did not produce '$builtDex'."
    }

    $targetDex = Join-Path $OutDir "palmo-ui-daemon.dex"
    $targetSha = Join-Path $OutDir "palmo-ui-daemon.dex.sha256"
    Copy-Item -LiteralPath $builtDex -Destination $tempDex

    $hash = (Get-FileHash -LiteralPath $tempDex -Algorithm SHA256).Hash.ToLowerInvariant()
    Set-Content -LiteralPath $tempSha -Value "$hash  palmo-ui-daemon.dex" -Encoding Ascii -NoNewline
    Publish-Artifact $tempDex $targetDex
    Publish-Artifact $tempSha $targetSha
    $size = (Get-Item -LiteralPath $targetDex).Length

    Write-Host ""
    Write-Host "Built:   $targetDex ($size bytes)"
    Write-Host "SHA-256: $hash"
    Write-Host "Sidecar: $targetSha"
} finally {
    if (Test-Path -LiteralPath $tempDex -PathType Leaf) {
        [System.IO.File]::Delete($tempDex)
    }
    if (Test-Path -LiteralPath $tempSha -PathType Leaf) {
        [System.IO.File]::Delete($tempSha)
    }
    if (Test-Path -LiteralPath $tempRoot) {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
