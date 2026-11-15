<#
.SYNOPSIS
  把多个识图子智能体返回的 JSON 合并成 triage.ps1 能吃的 judgments.json。
  顺带校验：条目是否缺路径、路径是否在根目录下、verdict/category 是否合法、有没有漏判。

.EXAMPLE
  pwsh -NoProfile -Command "& '$S\aggregate.ps1' -Path 'C:\Users\autod\OneDrive\图片' -Inputs 'a.json','b.json' -OutFile 'judgments.json'"

.NOTES
  -Inputs 是数组参数：用 -File 调用时 "a","b" 会整串当一个元素，必须用 -Command 内联调用。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Path,
  [Parameter(Mandatory)][string[]]$Inputs,
  [Parameter(Mandatory)][string]$OutFile,
  [switch]$RequireAll      # 目录里每张图都必须有判定，否则报缺
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$utf8 = New-Object System.Text.UTF8Encoding $false

if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
  Write-Host "FAILED: 目录不存在：$Path"
  exit 2
}
$root = (Resolve-Path -LiteralPath $Path).Path.TrimEnd('\')

$all = @()
foreach ($f in $Inputs) {
  if (-not (Test-Path -LiteralPath $f)) { Write-Host "SKIP_MISSING_INPUT: $f"; continue }
  $txt = [System.IO.File]::ReadAllText($f, $utf8).Trim()
  # 子智能体有时会包一层 ```json 围栏，剥掉
  if ($txt -match '```(?:json)?\s*([\s\S]*?)\s*```') { $txt = $Matches[1].Trim() }
  try { $obj = $txt | ConvertFrom-Json }
  catch {
    Write-Host "BAD_JSON: $f :: $($_.Exception.Message)"
    continue
  }
  $items = if ($obj.PSObject.Properties.Name -contains 'items') { @($obj.items) } else { @($obj) }
  $all += $items
}

if ($all.Count -eq 0) {
  Write-Host 'FAILED: 没有解析出任何条目'
  exit 2
}

$norm = @(); $badVerdict = @(); $badCat = @(); $noPath = @(); $outside = @()
foreach ($it in $all) {
  $p = [string]$it.path
  if (-not $p) { $p = [string]$it.name }
  if ([string]::IsNullOrWhiteSpace($p)) { $noPath += '（条目既无 path 也无 name）'; continue }

  $full = if ([System.IO.Path]::IsPathRooted($p)) { $p } else { Join-Path $root $p }
  $full = [System.IO.Path]::GetFullPath($full)
  if (-not $full.StartsWith($root + '\', [System.StringComparison]::OrdinalIgnoreCase)) { $outside += $p; continue }
  $rel = $full.Substring($root.Length + 1)
  if ([string]::IsNullOrWhiteSpace($rel)) { $noPath += "（路径退化成根目录：$p）"; continue }

  $v = ([string]$it.verdict).Trim().ToLowerInvariant()
  if ($v -notin @('trash', 'keep', 'uncertain')) { $badVerdict += "$rel => '$v'"; continue }

  # category 只认 A~E；空/非法一律记下来（triage 会把空类别按拒绝处理，这里只做提示）
  $cat = ([string]$it.category).Trim().ToUpperInvariant()
  if ($cat -and $cat -notin @('A', 'B', 'C', 'D', 'E')) { $badCat += "$rel => '$cat'" }
  if (-not $cat) { $badCat += "$rel => （缺失）" }

  # 时间戳：从 Snipaste 文件名回溯，报告分组要用
  $ts = $null
  if ([System.IO.Path]::GetFileName($full) -match '_(?<d>\d{4}-\d{2}-\d{2})_(?<h>\d{2})-(?<m>\d{2})-(?<s>\d{2})\.\w+$') {
    try {
      $ts = [datetime]::ParseExact("$($Matches['d']) $($Matches['h']):$($Matches['m']):$($Matches['s'])",
        'yyyy-MM-dd HH:mm:ss', [cultureinfo]::InvariantCulture).ToString('s')
    } catch { $ts = $null }
  }

  $norm += [pscustomobject]@{
    name        = [System.IO.Path]::GetFileName($full)
    rel         = $rel
    path        = $full
    verdict     = $v
    category    = $cat
    confidence  = ([string]$it.confidence).Trim().ToLowerInvariant()
    reason      = [string]$it.reason
    window_type = [string]$it.window_type
    timestamp   = $ts
  }
}

# 去重（同一张图被两个批次都判了：保留先说到的）
$seen = @{}; $dedup = @()
foreach ($n in $norm) { if (-not $seen.ContainsKey($n.rel)) { $seen[$n.rel] = $true; $dedup += $n } }
if ($dedup.Count -ne $norm.Count) { Write-Host "DEDUP: 去掉 $($norm.Count - $dedup.Count) 条重复" }

if ($noPath.Count) { Write-Host "SKIP_NO_PATH: $($noPath.Count) 条没有可用路径"; $noPath | ForEach-Object { Write-Host "  - $_" } }
if ($outside.Count) { Write-Host "SKIP_OUTSIDE_ROOT: $($outside.Count) 条路径不在根目录下"; $outside | ForEach-Object { Write-Host "  - $_" } }
if ($badVerdict.Count) { Write-Host "SKIP_BAD_VERDICT: $($badVerdict.Count) 条"; $badVerdict | ForEach-Object { Write-Host "  - $_" } }
if ($badCat.Count) { Write-Host "WARN_BAD_CATEGORY: $($badCat.Count) 条（这些条目搬移时会被拒绝）"; $badCat | ForEach-Object { Write-Host "  - $_" } }

if ($RequireAll) {
  $have = @($dedup | Select-Object -ExpandProperty rel)
  # 与 inventory 同一扫描深度：顶层 + 一级子目录，跳过 .deleted
  $dirs = @(Get-Item -LiteralPath $root) + @(Get-ChildItem -LiteralPath $root -Directory -Force | Where-Object { $_.Name -ne '.deleted' })
  $disk = @(foreach ($d in $dirs) {
      Get-ChildItem -LiteralPath $d.FullName -File -Force |
        Where-Object { $_.Extension -match '^\.(png|jpg|jpeg|webp|bmp)$' } |
        ForEach-Object { $_.FullName.Substring($root.Length + 1) }
    })
  $missing = @($disk | Where-Object { $_ -notin $have })
  if ($missing.Count) {
    Write-Host "MISSING_JUDGMENT: $($missing.Count) 张图没有判定（补跑或去掉 -RequireAll）"
    $missing | ForEach-Object { Write-Host "  - $_" }
    exit 1
  }
}

$dir = Split-Path -Parent $OutFile
if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
[System.IO.File]::WriteAllText($OutFile, (@{ items = $dedup } | ConvertTo-Json -Depth 5), $utf8)

Write-Host ("WROTE: {0}  ({1} 条)" -f $OutFile, $dedup.Count)
Write-Host ("  trash {0} · keep {1} · uncertain {2}" -f
  @($dedup | Where-Object verdict -eq 'trash').Count,
  @($dedup | Where-Object verdict -eq 'keep').Count,
  @($dedup | Where-Object verdict -eq 'uncertain').Count)
Write-Host ("  A {0} · B {1} · C {2} · D {3} · E {4}" -f
  @($dedup | Where-Object category -eq 'A').Count, @($dedup | Where-Object category -eq 'B').Count,
  @($dedup | Where-Object category -eq 'C').Count, @($dedup | Where-Object category -eq 'D').Count,
  @($dedup | Where-Object category -eq 'E').Count)
exit 0
