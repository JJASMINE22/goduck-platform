# Regenerate HarmonyOS app icons from the project logo (frontend/public/assistant_logo.png).
# Outputs: entry foreground/background/startIcon + AppScope foreground/background.
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 misparses BOM-less UTF-8 comments.
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $scriptDir) {
  $scriptDir = $PSScriptRoot
}
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptDir))
$srcPath = Join-Path $repo 'frontend\public\assistant_logo.png'
if (-not (Test-Path $srcPath)) {
  Write-Output "ERROR: logo not found, resolved repo root: $repo"
  exit 1
}

Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($srcPath)
$bmpSrc = New-Object System.Drawing.Bitmap($srcPath)
Write-Output ("SOURCE: {0}x{1}" -f $src.Width, $src.Height)

# corner alpha sum decides whether the source has a transparent background
$alphaSum = 0
$alphaSum += $bmpSrc.GetPixel(0, 0).A
$alphaSum += $bmpSrc.GetPixel($bmpSrc.Width - 1, 0).A
$alphaSum += $bmpSrc.GetPixel(0, $bmpSrc.Height - 1).A
$alphaSum += $bmpSrc.GetPixel($bmpSrc.Width - 1, $bmpSrc.Height - 1).A
$transparent = ($alphaSum -lt 40)
Write-Output ("SOURCE_BG_TRANSPARENT: {0} (alphaSum={1})" -f $transparent, $alphaSum)

$brand = [System.Drawing.Color]::FromArgb(255, 0x1A, 0x73, 0xE8)
if ($transparent) {
  # transparent source: foreground = duck scaled to 65%, background = brand blue
  $fgColor = [System.Drawing.Color]::FromArgb(0, 0, 0, 0)
  $fgRatio = 0.65
} else {
  # opaque source: foreground = white fill + duck 72% (sticker outline acts as separator)
  $fgColor = [System.Drawing.Color]::FromArgb(255, 255, 255, 255)
  $fgRatio = 0.72
}

function Save-Layer {
  param([System.Drawing.Image]$image, [int]$size, [double]$ratio, [System.Drawing.Color]$bg, [string]$outPath)
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear($bg)
  if ($ratio -gt 0) {
    $target = [int]($size * $ratio)
    $scale = [Math]::Min($target / $image.Width, $target / $image.Height)
    $w = [int]([Math]::Round($image.Width * $scale))
    $h = [int]([Math]::Round($image.Height * $scale))
    $x = [int](($size - $w) / 2)
    $y = [int](($size - $h) / 2)
    $g.DrawImage($image, $x, $y, $w, $h)
  }
  $g.Dispose()
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Output ("saved: {0} ({1}x{1})" -f $outPath, $size)
}

$entryMedia = Join-Path $repo 'mobile\harmony\entry\src\main\resources\base\media'
$appMedia = Join-Path $repo 'mobile\harmony\AppScope\resources\base\media'

Save-Layer $src 1024 $fgRatio $fgColor (Join-Path $entryMedia 'foreground.png')
Save-Layer $src 1024 0 $brand (Join-Path $entryMedia 'background.png')
Save-Layer $src 152 0.68 $brand (Join-Path $entryMedia 'startIcon.png')
Save-Layer $src 1024 $fgRatio $fgColor (Join-Path $appMedia 'foreground.png')
Save-Layer $src 1024 0 $brand (Join-Path $appMedia 'background.png')

$src.Dispose()
$bmpSrc.Dispose()
