# LocalMCP Windows Installer (Desktop bundles Electron 45.6 / Node 24.23; CLI requires Node.js >= 24)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = 'newwangshaofeng/local-mcp'
$ReleaseBase = "https://github.com/$Repo/releases/latest/download"
$MsiName = 'LocalMCP-win-x64.msi'
$MsiUrl = "$ReleaseBase/$MsiName"
$SumsUrl = "$ReleaseBase/SHA256SUMS.txt"

$tempRoot = if ($env:TEMP) { $env:TEMP } else { [System.IO.Path]::GetTempPath() }
if (-not $tempRoot) { throw "Cannot resolve TEMP directory." }

function ConvertFrom-SumsRaw {
  param(
    [AllowNull()]$Raw
  )
  if ($null -eq $Raw) { return '' }
  $text = if ($Raw -is [byte[]]) {
    [System.Text.Encoding]::UTF8.GetString($Raw)
  } else {
    [string]$Raw
  }
  return $text.TrimStart([char]0xFEFF)
}

function Get-ExpectedSha256FromText {
  param(
    [AllowEmptyString()][string]$SumsText,
    [Parameter(Mandatory = $true)][string]$ArtifactName
  )
  if ([string]::IsNullOrEmpty($SumsText)) { return '' }
  foreach ($line in ($SumsText -split "`r?`n")) {
    $trimmed = $line.Trim()
    if ($trimmed -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
      if ($Matches[2].Trim() -ieq $ArtifactName) {
        return $Matches[1].ToLowerInvariant()
      }
    }
  }
  return ''
}

function Get-ReleaseSumsText {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$TempRoot,
    [switch]$SkipCurl
  )

  $curlExe = if (-not $SkipCurl) { Get-Command 'curl.exe' -ErrorAction SilentlyContinue } else { $null }
  if ($curlExe) {
    $sumsTempPath = Join-Path $TempRoot ("LocalMCP-SHA256SUMS-$([Guid]::NewGuid().ToString('N')).txt")
    try {
      & $curlExe.Source -fsSL --retry 3 --connect-timeout 15 --output $sumsTempPath $Url 2>$null
      if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $sumsTempPath)) {
        $fileRaw = Get-Content -LiteralPath $sumsTempPath -Raw -Encoding UTF8
        $text = ConvertFrom-SumsRaw -Raw $fileRaw
        if (-not [string]::IsNullOrWhiteSpace($text)) {
          return $text
        }
      }
    } catch {
    } finally {
      Remove-Item -LiteralPath $sumsTempPath -Force -ErrorAction SilentlyContinue
    }
    Write-Warning "[LocalMCP] curl.exe failed to fetch checksums, falling back to Invoke-WebRequest..."
  }

  $raw = (Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 20).Content
  return (ConvertFrom-SumsRaw -Raw $raw)
}

Write-Host "[LocalMCP] Fetching release checksums..."
$sumsText = Get-ReleaseSumsText -Url $SumsUrl -TempRoot $tempRoot
$expectedHash = Get-ExpectedSha256FromText -SumsText $sumsText -ArtifactName $MsiName
if (-not $expectedHash) {
  throw "Could not find SHA-256 entry for $MsiName in SHA256SUMS.txt."
}

$hashTag = $expectedHash.Substring(0, 12)
$partPath = Join-Path $tempRoot "LocalMCP-win-x64-$hashTag.msi.part"
$msiPath = Join-Path $tempRoot "LocalMCP-win-x64-$hashTag.msi"

function Download-WithResume {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$Destination
  )

  $curlExe = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
  if ($curlExe) {
    & $curlExe.Source -fSL -C - --retry 5 --retry-delay 2 --connect-timeout 15 --output $Destination $Url
    if ($LASTEXITCODE -eq 0) { return }
    Write-Warning "[LocalMCP] curl.exe exited with code $LASTEXITCODE, retrying with HttpWebRequest..."
  }

  $maxAttempts = 5
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    $offset = if (Test-Path -LiteralPath $Destination) { (Get-Item -LiteralPath $Destination).Length } else { 0 }
    try {
      $req = [System.Net.HttpWebRequest]::Create($Url)
      $req.UserAgent = 'LocalMCP-Installer/1.0'
      $req.AllowAutoRedirect = $true
      $req.Timeout = 25000
      $req.ReadWriteTimeout = 25000
      if ($offset -gt 0) {
        $req.AddRange([int64]$offset)
      }
      $resp = $req.GetResponse()
      try {
        $statusCode = [int]$resp.StatusCode
        $mode = if ($statusCode -eq 206 -and $offset -gt 0) { [System.IO.FileMode]::Append } else { [System.IO.FileMode]::Create }
        $inStream = $resp.GetResponseStream()
        $outStream = [System.IO.File]::Open($Destination, $mode, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try {
          $buffer = New-Object byte[] 65536
          while (($read = $inStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $outStream.Write($buffer, 0, $read)
          }
        } finally {
          $outStream.Dispose()
          $inStream.Dispose()
        }
        return
      } finally {
        $resp.Dispose()
      }
    } catch {
      if ($attempt -ge $maxAttempts) { throw }
      Start-Sleep -Seconds ([Math]::Min(8, $attempt * 2))
    }
  }
}

$needDownload = $true
if (Test-Path -LiteralPath $msiPath) {
  $existingHash = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($existingHash -eq $expectedHash) {
    $needDownload = $false
  } else {
    Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
  }
}

if ($needDownload) {
  Write-Host "[LocalMCP] Downloading $MsiName (resume enabled)..."
  Download-WithResume -Url $MsiUrl -Destination $partPath
  Move-Item -LiteralPath $partPath -Destination $msiPath -Force
}

Write-Host "[LocalMCP] Verifying SHA-256..."
$actualHash = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualHash -ne $expectedHash) {
  Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
  throw "SHA-256 verification failed. Expected $expectedHash, got $actualHash."
}

$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [Environment]::GetFolderPath('LocalApplicationData') }
if (-not $localAppData) { throw "Cannot resolve LOCALAPPDATA directory." }
$canonicalDir = Join-Path $localAppData 'Programs\LocalMCP'
$legacyLowerDir = Join-Path $localAppData 'Programs\local-mcp'
$installPrefixes = @($canonicalDir, $legacyLowerDir) | ForEach-Object { $_.TrimEnd('\').ToLowerInvariant() + '\' }

foreach ($procName in @('LocalMCP', 'cloudflared', 'frpc', 'Everything', 'cua-driver', 'node')) {
  Get-Process -Name $procName -ErrorAction SilentlyContinue | ForEach-Object {
    $procPath = ''
    try { $procPath = [string]$_.Path } catch {}
    if ($procPath) {
      $normProc = $procPath.ToLowerInvariant()
      if ($installPrefixes | Where-Object { $normProc.StartsWith($_) }) {
        Write-Host "[LocalMCP] Closing running $procName instance..."
        Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
      }
    }
  }
}
for ($i = 0; $i -lt 20; $i++) {
  $still = Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue | Where-Object {
    $p = ''
    try { $p = [string]$_.Path } catch {}
    $p -and ($installPrefixes | Where-Object { $p.ToLowerInvariant().StartsWith($_) })
  }
  if (-not $still) { break }
  Start-Sleep -Milliseconds 250
}

Write-Host "[LocalMCP] Installing silently via msiexec..."
$proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', $msiPath, 'REINSTALLMODE=amus', '/qn', '/norestart') -Wait -PassThru -WindowStyle Hidden
if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {
  throw "msiexec installation failed with exit code $($proc.ExitCode)."
}
function Get-AppPkgVer([string]$dir) {
  $pkgPath = Join-Path $dir 'resources\app\package.json'
  if (-not (Test-Path -LiteralPath $pkgPath)) { return [version]'0.0.0' }
  try {
    $raw = (Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version
    return [version](([string]$raw) -replace '^[^0-9]*', '')
  } catch { return [version]'0.0.0' }
}
$canonVer = Get-AppPkgVer $canonicalDir
$lowerVer = Get-AppPkgVer $legacyLowerDir
$installDir = if ((Test-Path -LiteralPath (Join-Path $canonicalDir 'LocalMCP.exe')) -and ($canonVer -ge $lowerVer)) {
  $canonicalDir
} elseif (Test-Path -LiteralPath (Join-Path $legacyLowerDir 'LocalMCP.exe')) {
  $legacyLowerDir
} else {
  $canonicalDir
}

foreach ($candDir in @($canonicalDir, $legacyLowerDir)) {
  if (Test-Path -LiteralPath $candDir) {
    Get-ChildItem -LiteralPath $candDir -Filter 'Uninstall *.exe' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    $normDir = $candDir.TrimEnd('\').ToLowerInvariant()
    Get-ChildItem -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object {
      $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
      if ($props -and $props.WindowsInstaller -ne 1) {
        $loc = ([string]$props.InstallLocation).Trim().Trim('"').TrimEnd('\').ToLowerInvariant()
        $uninst = ([string]$props.UninstallString).Trim()
        $isMsi = $uninst -match '(?i)msiexec'
        if (-not $isMsi -and ($loc -eq $normDir -or ($uninst -and $uninst.ToLowerInvariant().Contains($normDir)))) {
          Remove-Item -LiteralPath $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue
        }
      }
    }
  }
}

$targetExe = Join-Path $installDir 'LocalMCP.exe'
if (Test-Path -LiteralPath $targetExe) {
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $hadDeadPubDesk = $false
    foreach ($pubLnk in @('C:\Users\Public\Desktop\本地智控.lnk', 'C:\ProgramData\Microsoft\Windows\Start Menu\Programs\本地智控.lnk')) {
      if (Test-Path -LiteralPath $pubLnk) {
        $psc = $wsh.CreateShortcut($pubLnk)
        $ptp = [string]$psc.TargetPath
        if (-not $ptp -or -not (Test-Path -LiteralPath $ptp) -or ($ptp -ne $targetExe)) {
          if ($pubLnk -like '*Desktop*') { $hadDeadPubDesk = $true }
          Remove-Item -LiteralPath $pubLnk -Force -ErrorAction SilentlyContinue
        }
      }
    }
    $smLnk = Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'
    $smSc = if (Test-Path -LiteralPath $smLnk) { $wsh.CreateShortcut($smLnk) } else { $null }
    if (-not $smSc -or -not $smSc.TargetPath -or -not (Test-Path -LiteralPath $smSc.TargetPath) -or ($smSc.TargetPath -ne $targetExe)) {
      if (Test-Path -LiteralPath $smLnk) { Remove-Item -LiteralPath $smLnk -Force -ErrorAction SilentlyContinue }
      $nsc = $wsh.CreateShortcut($smLnk)
      $nsc.TargetPath = $targetExe
      $nsc.WorkingDirectory = $installDir
      $nsc.IconLocation = "$targetExe,0"
      $nsc.Save()
    }
    $dkLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'
    $dkExists = Test-Path -LiteralPath $dkLnk
    $dkTp = if ($dkExists) { [string]($wsh.CreateShortcut($dkLnk).TargetPath) } else { '' }
    if (($dkExists -and (-not $dkTp -or -not (Test-Path -LiteralPath $dkTp) -or ($dkTp -ne $targetExe))) -or (-not $dkExists -and $hadDeadPubDesk)) {
      if ($dkExists) { Remove-Item -LiteralPath $dkLnk -Force -ErrorAction SilentlyContinue }
      $dsc = $wsh.CreateShortcut($dkLnk)
      $dsc.TargetPath = $targetExe
      $dsc.WorkingDirectory = $installDir
      $dsc.IconLocation = "$targetExe,0"
      $dsc.Save()
    }
  } catch {}
}
if (($installDir -eq $canonicalDir) -and (Test-Path -LiteralPath $legacyLowerDir) -and (Test-Path -LiteralPath (Join-Path $legacyLowerDir 'LocalMCP.exe')) -and ($canonVer -ge $lowerVer)) {
  try {
    Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyLowerDir, 'OnlyErrorDialogs', 'SendToRecycleBin')
  } catch {
    Get-ChildItem -LiteralPath $legacyLowerDir -Recurse -Force -ErrorAction SilentlyContinue | Where-Object {
      $_.Attributes -band [IO.FileAttributes]::ReparsePoint
    } | ForEach-Object {
      try {
        if ($_.Attributes -band [IO.FileAttributes]::Directory) { [System.IO.Directory]::Delete($_.FullName, $false) }
        else { [System.IO.File]::Delete($_.FullName) }
      } catch {}
    }
    Remove-Item -LiteralPath $legacyLowerDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue

if (Test-Path -LiteralPath $targetExe) {
  Write-Host "[LocalMCP] Launching LocalMCP..."
  Start-Process -FilePath $targetExe
  Write-Host "[LocalMCP] Installed successfully: $targetExe"
} else {
  Write-Host "[LocalMCP] Installation finished."
}
