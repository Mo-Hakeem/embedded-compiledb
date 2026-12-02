$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Add-Type -AssemblyName System.Drawing
$size = 128; $bmp = New-Object System.Drawing.Bitmap $size, $size; $g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAlias'
$bgRect = New-Object System.Drawing.Rectangle 0, 0, $size, $size
$bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $bgRect, ([System.Drawing.Color]::FromArgb(14, 116, 144)), ([System.Drawing.Color]::FromArgb(15, 23, 42)), 45
$g.FillRectangle($bgBrush, $bgRect); $bgBrush.Dispose()
$fontBig = New-Object System.Drawing.Font('Consolas', 44, [System.Drawing.FontStyle]::Bold)
$fmt = New-Object System.Drawing.StringFormat; $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
$g.DrawString('{}', $fontBig, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, 30, $size, 70), $fmt)
$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(103, 232, 249)), 3
$g.DrawRectangle($pen, 30, 8, 68, 12); $pen.Dispose()
$bmp.Save((Join-Path $root 'icon.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose(); $fontBig.Dispose(); $fmt.Dispose()
Get-Item (Join-Path $root 'icon.png') | Select-Object Name, Length
