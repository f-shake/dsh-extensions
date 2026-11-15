<#
.SYNOPSIS
  把 judgments.json 渲染成一份人可读的 Markdown 清理清单（按日期分组，带理由）。只读，不动任何文件。

.DESCRIPTION
  口径与 triage.ps1 一致：**只有 category 在 -AllowCategory 内（默认 A/B）的 trash 才会被真的搬**。
  其余 verdict=trash 但类别不在白名单里的（C/D/E），单独列在「trash 但不会搬」一节——
  免得清单承诺了不会发生的搬移。

.EXAMPLE
  pwsh -NoProfile -File report.ps1 -Path "C:\Users\autod\OneDrive\图片" `
    -Judgments "$env:TEMP\triage\judgments.json" -OutFile "$env:TEMP\triage\清单.md"
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Path,
  [Parameter(Mandatory)][string]$Judgments,
  [string]$OutFile,
  [char[]]$AllowCategory = @('A', 'B'),
  [switch]$Borderline          # 额外列出证据偏弱的可清项（medium/low 置信）
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$utf8 = New-Object System.Text.UTF8Encoding $false

if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
  Write-Host "FAILED: 目录不存在：$Path"
  exit 2
}
if (-not (Test-Path -LiteralPath $Judgments)) {
  Write-Host "FAILED: 找不到判定文件：$Judgments"
  exit 2
}
$root = (Resolve-Path -LiteralPath $Path).Path.TrimEnd('\')
$allow = @($AllowCategory | ForEach-Object { ([string]$_).Trim().ToUpperInvariant() })

$raw = [System.IO.File]::ReadAllText($Judgments, $utf8) | ConvertFrom-Json
$items = if ($raw.PSObject.Properties.Name -contains 'items') { @($raw.items) } else { @($raw) }

# 时间戳：优先用 aggregate 带过来的 timestamp，其次从文件名回溯，最后标「未知（无时间戳）」
$withDate = foreach ($it in $items) {
  $ts = $null
  if ($it.PSObject.Properties.Name -contains 'timestamp' -and $it.timestamp) {
    try { $ts = [datetime]$it.timestamp } catch { $ts = $null }
  }
  if (-not $ts -and ([string]$it.name) -match '_(?<d>\d{4}-\d{2}-\d{2})_(?<h>\d{2})-(?<m>\d{2})-(?<s>\d{2})\.\w+$') {
    try {
      $ts = [datetime]::ParseExact("$($Matches['d']) $($Matches['h']):$($Matches['m']):$($Matches['s'])",
        'yyyy-MM-dd HH:mm:ss', [cultureinfo]::InvariantCulture)
    } catch { $ts = $null }
  }
  [pscustomobject]@{ Item = $it; Date = $(if ($ts) { $ts.ToString('yyyy-MM-dd') } else { '未知（无时间戳）' }) }
}

$catOf = { param($x) ([string]$x.Item.category).Trim().ToUpperInvariant() }
$trashAll = @($withDate | Where-Object { ([string]$_.Item.verdict).Trim().ToLowerInvariant() -eq 'trash' })
$movable = @($trashAll | Where-Object { $allow -contains (& $catOf $_) })
$notMoving = @($trashAll | Where-Object { $allow -notcontains (& $catOf $_) })
$keep = @($withDate | Where-Object { ([string]$_.Item.verdict).Trim().ToLowerInvariant() -eq 'keep' })
$unc = @($withDate | Where-Object { ([string]$_.Item.verdict).Trim().ToLowerInvariant() -eq 'uncertain' })

$sb = New-Object System.Text.StringBuilder
function W([string]$s) { [void]$sb.AppendLine($s) }
function Esc([string]$s) { $s -replace '\|', '\|' }

W "# 截图清理清单"
W ""
W ("- 目录：``{0}``" -f $root)
W ("- 生成：{0}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm'))
W ("- 共 {0} 张：**将搬移 {1}** · 保留 {2} · 待定 {3}" -f $items.Count, $movable.Count, $keep.Count, $unc.Count)
if ($notMoving.Count) { W ("- 另有 {0} 张 verdict=trash 但类别不在 {1} 内，**不会搬**，见文末" -f $notMoving.Count, ($allow -join '/')) }
W ""

W ("## 将搬移（类别 {0}，进 .deleted）" -f ($allow -join '/'))
W ""
if ($movable.Count -eq 0) { W "（无）"; W "" }
foreach ($g in ($movable | Group-Object Date | Sort-Object Name)) {
  W ("### {0} · {1} 张" -f $g.Name, $g.Count)
  W ""
  W "| # | 文件 | 类别 | 置信 | 理由 |"
  W "|---|---|---|---|---|"
  $i = 0
  foreach ($x in ($g.Group | Sort-Object { $_.Item.name })) {
    $i++
    $it = $x.Item
    $cat = if ($it.category) { $it.category } else { '—' }
    $conf = if ($it.confidence) { $it.confidence } else { '—' }
    W ("| {0} | {1} | {2} | {3} | {4} |" -f $i, (Esc ([string]$it.name)), $cat, $conf, (Esc ([string]$it.reason)))
  }
  W ""
}

if ($notMoving.Count) {
  W "## trash 但不会搬（类别不在白名单）"
  W ""
  W "这些条目被判为 trash，但类别是 C/D/E，脚本会 `SKIP_CATEGORY` 拒绝。列出来是为了让你知道**清单没有多报**；真要清得单独点名。"
  W ""
  W "| 文件 | 类别 | 理由 |"
  W "|---|---|---|"
  foreach ($x in ($notMoving | Sort-Object { $_.Item.name })) {
    W ("| {0} | {1} | {2} |" -f (Esc ([string]$x.Item.name)), $x.Item.category, (Esc ([string]$x.Item.reason)))
  }
  W ""
}

if ($unc.Count) {
  W "## 待定（不会搬）"
  W ""
  W "| 文件 | 类别 | 理由 |"
  W "|---|---|---|"
  foreach ($x in ($unc | Sort-Object { $_.Item.name })) {
    W ("| {0} | {1} | {2} |" -f (Esc ([string]$x.Item.name), $x.Item.category, (Esc ([string]$x.Item.reason))))
  }
  W ""
}

if ($keep.Count) {
  W "## 保留（按类别汇总）"
  W ""
  foreach ($g in ($keep | Group-Object { ([string]$_.Item.category) } | Sort-Object Name)) {
    $sample = ($g.Group | Select-Object -First 6 | ForEach-Object { [string]$_.Item.name }) -join '；'
    W ("- **{0} 类** {1} 张：{2}" -f $g.Name, $g.Count, $sample)
  }
  W ""
}

# 最容易被认为「漏清」的一块：类别在清理范围内（A/B），但被判了 keep
$abKeep = @($keep | Where-Object { $allow -contains (& $catOf $_) })
if ($abKeep.Count) {
  W "## 保留但属于清理范围（可能你觉得该清的那些）"
  W ""
  W "这些图在清理范围内，但判定认为有留存价值或含硬数据。要清就单独点名。"
  W ""
  W "| 文件 | 类别 | 置信 | 保留理由 |"
  W "|---|---|---|---|"
  foreach ($x in ($abKeep | Sort-Object { $_.Item.name })) {
    W ("| {0} | {1} | {2} | {3} |" -f (Esc ([string]$x.Item.name), $x.Item.category, $x.Item.confidence, (Esc ([string]$x.Item.reason))))
  }
  W ""
}

if ($Borderline) {
  W "## 证据偏弱的可清项（置信 medium/low）"
  W ""
  W "| 文件 | 类别 | 置信 | 理由 |"
  W "|---|---|---|---|"
  foreach ($x in ($movable | Where-Object { $_.Item.confidence -in @('medium', 'low') } | Sort-Object { $_.Item.name })) {
    W ("| {0} | {1} | {2} | {3} |" -f (Esc ([string]$x.Item.name), $x.Item.category, $x.Item.confidence, (Esc ([string]$x.Item.reason))))
  }
  W ""
}

$md = $sb.ToString()
if ($OutFile) {
  $dir = Split-Path -Parent $OutFile
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [System.IO.File]::WriteAllText($OutFile, $md, $utf8)
  Write-Host "WROTE: $OutFile"
  Write-Host ("  将搬移 {0} · 保留 {1} · 待定 {2} · trash 不搬 {3}" -f $movable.Count, $keep.Count, $unc.Count, $notMoving.Count)
}
else { Write-Output $md }
exit 0
