param([int]$Port = 38451)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$HtmlPath = Join-Path $RootDir 'lumina_worship.html'
$DataDir = Join-Path $RootDir 'data'
$DbPath = Join-Path $DataDir 'db.json'
$SlidesDir = Join-Path $DataDir 'slides-externos'
if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
if (-not (Test-Path $SlidesDir)) { New-Item -ItemType Directory -Path $SlidesDir -Force | Out-Null }

# TcpListener em 127.0.0.1 NAO exige Administrador no Windows (diferente do HttpListener!)
$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
try {
  $listener.Start()
} catch {
  exit 0
}

function Write-HttpResponse($stream, [int]$code, [string]$statusText, [string]$contentType, [byte[]]$bodyBytes) {
  if ($null -eq $bodyBytes) { $bodyBytes = [byte[]]@() }
  $hdr = "HTTP/1.1 $code $statusText`r`nContent-Type: $contentType`r`nContent-Length: $($bodyBytes.Length)`r`nCache-Control: no-store`r`nConnection: close`r`n`r`n"
  $hdrBytes = [System.Text.Encoding]::ASCII.GetBytes($hdr)
  $stream.Write($hdrBytes, 0, $hdrBytes.Length)
  if ($bodyBytes.Length -gt 0) { $stream.Write($bodyBytes, 0, $bodyBytes.Length) }
  $stream.Flush()
}

function Send-Json($stream, $obj, [int]$code = 200) {
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $st = if ($code -eq 200) { 'OK' } elseif ($code -eq 404) { 'Not Found' } else { 'Error' }
  Write-HttpResponse $stream $code $st 'application/json; charset=utf-8' $bytes
}

while ($true) {
  $client = $null
  try {
    $client = $listener.AcceptTcpClient()
    $client.ReceiveTimeout = 15000
    $client.SendTimeout = 15000
    $stream = $client.GetStream()

    # Leitura dos cabecalhos HTTP ate \r\n\r\n
    $ms = New-Object System.IO.MemoryStream
    $buf = New-Object byte[] 8192
    $headerEnd = -1
    while ($headerEnd -lt 0) {
      $n = $stream.Read($buf, 0, $buf.Length)
      if ($n -le 0) { break }
      $ms.Write($buf, 0, $n)
      $all = $ms.ToArray()
      for ($k = 0; $k -le $all.Length - 4; $k++) {
        if ($all[$k] -eq 13 -and $all[$k+1] -eq 10 -and $all[$k+2] -eq 13 -and $all[$k+3] -eq 10) {
          $headerEnd = $k
          break
        }
      }
      if ($all.Length -gt 65536 -and $headerEnd -lt 0) { break }
    }
    if ($headerEnd -lt 0) { $client.Close(); continue }

    $allBytes = $ms.ToArray()
    $hdrText = [System.Text.Encoding]::ASCII.GetString($allBytes, 0, $headerEnd)
    $hdrLines = $hdrText -split "`r`n"
    $reqParts = $hdrLines[0] -split ' '
    $method = $reqParts[0].ToUpper()
    $rawUrl = if ($reqParts.Length -gt 1) { $reqParts[1] } else { '/' }
    $path = ($rawUrl -split '\?')[0]

    $contentLen = 0
    foreach ($hl in $hdrLines) {
      if ($hl -match '^Content-Length:\s*(\d+)') { $contentLen = [int]$matches[1] }
    }

    $bodyStart = $headerEnd + 4
    $bodyMs = New-Object System.IO.MemoryStream
    if ($allBytes.Length -gt $bodyStart) {
      $bodyMs.Write($allBytes, $bodyStart, $allBytes.Length - $bodyStart)
    }
    while ($bodyMs.Length -lt $contentLen) {
      $need = [Math]::Min($buf.Length, $contentLen - [int]$bodyMs.Length)
      $n = $stream.Read($buf, 0, $need)
      if ($n -le 0) { break }
      $bodyMs.Write($buf, 0, $n)
    }
    $bodyStr = if ($bodyMs.Length -gt 0) { [System.Text.Encoding]::UTF8.GetString($bodyMs.ToArray()) } else { '' }

    if ($path -eq '/api/health') {
      Send-Json $stream @{ ok = $true; engine = 'windows-tcp' }
    }
    elseif ($path -eq '/api/data' -and $method -eq 'GET') {
      if (Test-Path $DbPath) {
        $bytes = [System.IO.File]::ReadAllBytes($DbPath)
        Write-HttpResponse $stream 200 'OK' 'application/json; charset=utf-8' $bytes
      } else {
        Send-Json $stream @{ empty = $true } 404
      }
    }
    elseif ($path -eq '/api/data' -and ($method -eq 'PUT' -or $method -eq 'POST')) {
      if ($bodyStr.Length -gt 2) {
        $tmp = "$DbPath.tmp"
        [System.IO.File]::WriteAllText($tmp, $bodyStr, [System.Text.Encoding]::UTF8)
        Move-Item -Path $tmp -Destination $DbPath -Force
      }
      Send-Json $stream @{ ok = $true }
    }
    elseif ($path -eq '/api/monitors/system') {
      $mons = @()
      $i = 0
      foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
        $lbl = ($s.DeviceName -replace '^\\\\\.\\', '')
        $mons += @{
          index = $i; label = $lbl; isPrimary = [bool]$s.Primary
          left = $s.Bounds.X; top = $s.Bounds.Y; width = $s.Bounds.Width; height = $s.Bounds.Height
          availLeft = $s.WorkingArea.X; availTop = $s.WorkingArea.Y; availWidth = $s.WorkingArea.Width; availHeight = $s.WorkingArea.Height
          source = 'windows-os'
        }
        $i++
      }
      Send-Json $stream @{ monitors = $mons }
    }
    elseif ($path -eq '/api/cameras/system') {
      $drvs = @()
      $devs = Get-PnpDevice -Class Camera,Image,Media -Status OK -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -match 'cam|video|obs|capture|ndi|droid|iriun|usb|hdmi|elgato|blackmagic|vmix|manycam|virtual|epoc|webcam|integrated|hd' }
      foreach ($d in $devs) {
        if ($d.FriendlyName) { $drvs += @{ name = $d.FriendlyName; source = 'windows-pnp' } }
      }
      Send-Json $stream @{ drivers = $drvs }
    }
    elseif ($path -eq '/api/external-slides' -and $method -eq 'GET') {
      $files = @()
      Get-ChildItem -Path $SlidesDir -File -ErrorAction SilentlyContinue | ForEach-Object {
        $files += @{ name = $_.Name; size = $_.Length; mtimeMs = [int64](($_.LastWriteTimeUtc - [datetime]'1970-01-01').TotalMilliseconds) }
      }
      Send-Json $stream @{ folder = $SlidesDir; files = $files }
    }
    elseif ($path -eq '/api/external-slides/open' -and $method -eq 'POST') {
      $body = $bodyStr | ConvertFrom-Json
      $safe = [System.IO.Path]::GetFileName([string]$body.name)
      $full = Join-Path $SlidesDir $safe
      if ($safe -and (Test-Path $full)) {
        Start-Process -FilePath $full
        Send-Json $stream @{ ok = $true; opened = $safe }
      } else {
        Send-Json $stream @{ error = 'Arquivo nao encontrado' } 404
      }
    }
    elseif (($path -eq '/api/external-slides/open-upload' -or $path -eq '/api/external-slides/save') -and $method -eq 'POST') {
      $body = $bodyStr | ConvertFrom-Json
      $safe = ([System.IO.Path]::GetFileName([string]$body.name) -replace '[<>:"/\\|?*]', '_')
      $full = Join-Path $SlidesDir $safe
      if ($safe -and $body.base64) {
        [System.IO.File]::WriteAllBytes($full, [System.Convert]::FromBase64String([string]$body.base64))
        if ($path -eq '/api/external-slides/open-upload') { Start-Process -FilePath $full }
        Send-Json $stream @{ ok = $true; opened = $safe; saved = $safe }
      } else {
        Send-Json $stream @{ error = 'Invalido' } 400
      }
    }
    elseif ($path -eq '/api/update/apply-file' -and $method -eq 'POST') {
      $body = $bodyStr | ConvertFrom-Json
      if ($body.contentBase64) {
        if (Test-Path $HtmlPath) { Copy-Item -Path $HtmlPath -Destination "$HtmlPath.bak" -Force }
        [System.IO.File]::WriteAllBytes($HtmlPath, [System.Convert]::FromBase64String([string]$body.contentBase64))
        Send-Json $stream @{ ok = $true; message = 'Sistema atualizado sem perder dados!' }
      } else { Send-Json $stream @{ error = 'Arquivo invalido' } 400 }
    }
    elseif ($path -eq '/api/update/apply-url' -and $method -eq 'POST') {
      $body = $bodyStr | ConvertFrom-Json
      $u = [string]$body.url
      if ($u -match '^https?://') {
        try {
          $tmpUpd = "$HtmlPath.new"
          Invoke-WebRequest -Uri $u -OutFile $tmpUpd -UseBasicParsing -TimeoutSec 45
          if ((Test-Path $tmpUpd) -and (Get-Item $tmpUpd).Length -gt 50000) {
            if (Test-Path $HtmlPath) { Copy-Item -Path $HtmlPath -Destination "$HtmlPath.bak" -Force }
            Move-Item -Path $tmpUpd -Destination $HtmlPath -Force
            Send-Json $stream @{ ok = $true; message = 'Atualizado pela nuvem com sucesso!' }
          } else { Send-Json $stream @{ error = 'Download invalido ou muito pequeno' } 400 }
        } catch { Send-Json $stream @{ error = $_.Exception.Message } 500 }
      } else { Send-Json $stream @{ error = 'URL invalida' } 400 }
    }
    elseif ($path -eq '/favicon.ico') {
      Write-HttpResponse $stream 204 'No Content' 'image/x-icon' ([byte[]]@())
    }
    elseif ($path -eq '/' -or $path -eq '/index.html' -or $path -eq '/lumina_worship.html') {
      if (Test-Path $HtmlPath) {
        $bytes = [System.IO.File]::ReadAllBytes($HtmlPath)
        Write-HttpResponse $stream 200 'OK' 'text/html; charset=utf-8' $bytes
      } else {
        Send-Json $stream @{ error = 'HTML ausente' } 404
      }
    }
    else {
      Send-Json $stream @{ error = 'Not found' } 404
    }
  } catch {
  } finally {
    if ($client) { try { $client.Close() } catch {} }
  }
}
