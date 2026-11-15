<#
.SYNOPSIS
  截图清点 / 搬移 / 还原 三合一。默认全部只排练不落盘。

.DESCRIPTION
  -Mode move    （默认）读判定文件，把 verdict=trash 的截图搬进 <目录>\.deleted\<批次>\，写 manifest.json。
  -Mode restore 按 manifest 把文件原样搬回原相对路径（可用 -Names 只还原指定几张）。
  -Mode list    列出 .deleted 下所有批次与条目数（只读）。

  铁律：只有 verdict=trash **且 category 在 -AllowCategory 内**（默认只 A 调试 / B 汇报）的才搬；
  category 缺失或非法一律按拒绝处理（不做「没有类别就放行」的兜底）。
  娱乐、无关内容（D）默认拒绝搬移——那不在本技能的清理范围内。

  退出码：0 成功 · 1 有缺失/失败 · 2 参数或输入不合法
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Path,
  [ValidateSet('move', 'restore', 'list')][string]$Mode = 'move',
  [string]$Judgments,
  [string]$Batch,
  [string[]]$Names,
  [switch]$Apply,
  [switch]$IncludeUncertain,
  [char[]]$AllowCategory = @('A', 'B'),
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$utf8 = New-Object System.Text.UTF8Encoding $false

function Fail([string]$msg, [int]$code = 2) {
  Write-Host "FAILED: $msg"
  exit $code
}

if (-not (Test-Path -LiteralPath $Path -PathType Container)) { Fail "目录不存在：$Path" 2 }
$root = (Resolve-Path -LiteralPath $Path).Path.TrimEnd('\')
$deletedRoot = Join-Path $root '.deleted'

function Read-Json([string]$p) { [System.IO.File]::ReadAllText($p, $utf8) | ConvertFrom-Json }

# 原子写：先写临时文件再替换，避免中断/并发把 manifest 写成半截。
# 用 File.Move(overwrite) 而不是 File.Replace——后者第 3 个参数在 PowerShell 里会被绑成空串而不是 null。
function Write-JsonAtomic([string]$path, $obj) {
  if ([string]::IsNullOrWhiteSpace($path)) { throw 'Write-JsonAtomic: 目标路径为空' }
  $tmp = "$path.{0}.tmp" -f [guid]::NewGuid().ToString('N')
  try {
    [System.IO.File]::WriteAllText($tmp, ($obj | ConvertTo-Json -Depth 6), $utf8)
    [System.IO.File]::Move($tmp, $path, $true)
  }
  finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

# audit 追加：共享冲突时重试几次，别让「文件已搬走、审计行没落」
function Add-Audit([string]$path, [string]$line) {
  for ($i = 0; $i -lt 5; $i++) {
    try { [System.IO.File]::AppendAllText($path, $line + "`n", $utf8); return }
    catch {
      if ($i -eq 4) { Write-Host "AUDIT_FAILED: $($_.Exception.Message)"; return }
      Start-Sleep -Milliseconds 120
    }
  }
}

# 相对路径 → 根内绝对路径；越界/根路径/绝对路径一律返回 $null。
# 注意：只做字面路径前缀比较，不解析 reparse point（junction/符号链接）。
# 若根目录内本来就有指向外部的联接，经它拼出的路径仍会被当作「根内」——这是已知边界，不是防护。
function Get-InsidePath([string]$rel) {
  if ([string]::IsNullOrWhiteSpace($rel)) { return $null }
  if ([System.IO.Path]::IsPathRooted($rel)) { return $null }
  $full = [System.IO.Path]::GetFullPath((Join-Path $root $rel))
  if (-not $full.StartsWith($root + '\', [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
  return $full
}

# 绝对路径 → 必须落在根目录之内；否则 $null（restore 校验清单里的 MovedTo 用）。
# 同样不解析 reparse point。
function Get-InsideAbsolute([string]$abs) {
  if ([string]::IsNullOrWhiteSpace($abs)) { return $null }
  if (-not [System.IO.Path]::IsPathRooted($abs)) { return (Get-InsidePath $abs) }
  $full = [System.IO.Path]::GetFullPath($abs)
  if (-not $full.StartsWith($root + '\', [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
  return $full
}

# -Names 既接受逗号串（-File 调用会把 "a,b" 当一个元素）也接受逐个传入
$nameWant = @()
foreach ($n in $Names) {
  foreach ($part in ([string]$n -split ',')) {
    $t = $part.Trim()
    if ($t) { $nameWant += $t }
  }
}

# ───────────────────────── list ─────────────────────────
if ($Mode -eq 'list') {
  if (-not (Test-Path -LiteralPath $deletedRoot)) { Write-Host "EMPTY: 还没有 .deleted 目录"; exit 0 }
  $batches = Get-ChildItem -LiteralPath $deletedRoot -Directory -Force -ErrorAction SilentlyContinue | Sort-Object Name
  if (-not $batches) { Write-Host "EMPTY: .deleted 下没有批次"; exit 0 }
  $rows = foreach ($b in $batches) {
    $mf = Join-Path $b.FullName 'manifest.json'
    $n = 0; $bytes = 0; $created = ''
    if (Test-Path -LiteralPath $mf) {
      try {
        $m = Read-Json $mf
        $n = @($m.Items).Count
        $bytes = (@($m.Items) | Measure-Object Bytes -Sum).Sum
        $created = $m.Created
      } catch { $created = 'MANIFEST_UNREADABLE' }
    }
    else { $n = @(Get-ChildItem -LiteralPath $b.FullName -File -Force).Count; $created = 'NO_MANIFEST' }
    [pscustomobject]@{ Batch = $b.Name; Created = $created; Items = $n; MB = [math]::Round($bytes / 1MB, 1) }
  }
  $rows | Format-Table -AutoSize | Out-String -Width 160 | Write-Host
  Write-Host ("TOTAL: {0} 批 / {1} 个文件 / {2:N1} MB" -f @($rows).Count, (($rows | Measure-Object Items -Sum).Sum), (($rows | Measure-Object MB -Sum).Sum))
  exit 0
}

# ───────────────────────── restore ─────────────────────────
if ($Mode -eq 'restore') {
  if (-not (Test-Path -LiteralPath $deletedRoot)) { Fail "没有 .deleted 目录：$deletedRoot" }
  $targets = if ($Batch) {
    if ($Batch -match '[\\/]' -or $Batch -match '^\.\.') { Fail "批次名非法：$Batch" }
    $one = Join-Path $deletedRoot $Batch
    if (-not (Test-Path -LiteralPath $one)) { Fail "找不到批次：$Batch" }
    @(Get-Item -LiteralPath $one)
  } else {
    @(Get-ChildItem -LiteralPath $deletedRoot -Directory -Force | Sort-Object Name)
  }

  $todo = @(); $broken = @()
  foreach ($b in $targets) {
    $mf = Join-Path $b.FullName 'manifest.json'
    if (-not (Test-Path -LiteralPath $mf)) { Write-Host "SKIP_NO_MANIFEST: $($b.Name)"; continue }
    try { $m = Read-Json $mf }
    catch { $broken += "$($b.Name)（manifest 损坏：$($_.Exception.Message)）"; continue }
    foreach ($it in @($m.Items)) { $todo += [pscustomobject]@{ Batch = $b.Name; Item = $it } }
  }
  if ($broken.Count) {
    Write-Host "SKIP_BROKEN_MANIFEST: $($broken.Count) 批"
    $broken | ForEach-Object { Write-Host "  - $_" }
  }
  if ($todo.Count -eq 0) {
    if ($broken.Count) { Fail '没有可还原的条目（有批次 manifest 损坏）' 1 }
    Write-Host 'NOTHING_TO_RESTORE'; exit 0
  }

  if ($nameWant.Count) {
    $want = @{}
    foreach ($n in $nameWant) { $want[$n] = $true }
    $before = $todo.Count
    $todo = @($todo | Where-Object { $want.ContainsKey([string]$_.Item.Name) -or $want.ContainsKey([string]$_.Item.SourceRel) })
    if ($todo.Count -eq 0) { Write-Host "NOTHING_TO_RESTORE: -Names 指定的文件不在清单里（清单共 $before 条）"; exit 1 }
    Write-Host ("RESTORE_FILTER: 指定 {0} 个，命中 {1} 个" -f $nameWant.Count, $todo.Count)
  }

  Write-Host ("RESTORE_PLAN: {0} 个文件" -f $todo.Count)
  if (-not $Apply) {
    $todo | Select-Object @{n='Batch';e={$_.Batch}}, @{n='From';e={Split-Path -Leaf $_.Item.MovedTo}}, @{n='To';e={$_.Item.SourceRel}} |
      Format-Table -AutoSize | Out-String -Width 200 | Write-Host
    Write-Host 'DRY_RUN: 什么都没动。加 -Apply 才会真的还原。'
    exit 0
  }

  $ok = 0; $bad = @(); $doneKeys = @{}
  foreach ($t in $todo) {
    $relSafe = Get-InsidePath ([string]$t.Item.SourceRel)
    if (-not $relSafe) { $bad += "越界或非法路径，拒绝还原：$([string]$t.Item.SourceRel)"; continue }
    $srcSafe = Get-InsideAbsolute ([string]$t.Item.MovedTo)
    if (-not $srcSafe) { $bad += "清单里的来源路径越界，拒绝：$([string]$t.Item.MovedTo)"; continue }
    if (-not (Test-Path -LiteralPath $srcSafe)) { $bad += "缺失：$srcSafe"; continue }

    $dest = $relSafe
    if (Test-Path -LiteralPath $dest) {
      if (-not $Force) { $bad += "目标已存在，跳过（-Force 会改用 .restored 命名）：$($t.Item.SourceRel)"; continue }
      $dir = [System.IO.Path]::GetDirectoryName($dest)
      $stem = [System.IO.Path]::GetFileNameWithoutExtension($dest)
      $ext = [System.IO.Path]::GetExtension($dest)
      $seq = 1
      do {
        $dest = Join-Path $dir ("{0}.restored{1}{2}{3}" -f $stem, (Get-Date -Format 'HHmmss'), $(if ($seq -gt 1) { "-$seq" } else { '' }), $ext)
        $seq++
      } while (Test-Path -LiteralPath $dest)
    }
    $destDir = [System.IO.Path]::GetDirectoryName($dest)
    if ($destDir -and -not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
    try {
      Move-Item -LiteralPath $srcSafe -Destination $dest -ErrorAction Stop
      $ok++
      $doneKeys["$($t.Batch)|$([string]$t.Item.SourceRel)"] = $true
    }
    catch { $bad += "$($t.Item.SourceRel): $($_.Exception.Message)" }
  }

  # 还原掉的条目从 manifest 里剔除（并按批次补一条还原审计），避免清单与实际不符
  $audit = Join-Path $deletedRoot 'audit.jsonl'
  foreach ($b in $targets) {
    $mf = Join-Path $b.FullName 'manifest.json'
    if (-not (Test-Path -LiteralPath $mf)) { continue }
    try { $m = Read-Json $mf } catch { continue }   # 损坏的批次已在上面报过，这里不重复炸
    $remain = @()
    foreach ($it in @($m.Items)) {
      $key = "$($b.Name)|$([string]$it.SourceRel)"
      if ($doneKeys.ContainsKey($key)) {
        $line = [pscustomobject]@{ at = (Get-Date).ToString('s'); batch = $b.Name; action = 'restore'; from = $it.MovedTo; to = $it.SourceRel } | ConvertTo-Json -Compress
        Add-Audit $audit $line
      } else { $remain += $it }
    }
    $m.Items = $remain
    Write-JsonAtomic $mf $m
  }

  Write-Host ("RESTORED: {0}" -f $ok)
  if ($bad.Count) { $bad | ForEach-Object { Write-Host "  - $_" }; exit 1 }
  exit 0
}

# ───────────────────────── move ─────────────────────────
if (-not $Judgments) { Fail 'move 模式需要 -Judgments <判定文件.json>' }
if (-not (Test-Path -LiteralPath $Judgments)) { Fail "找不到判定文件：$Judgments" }

try { $raw = Read-Json $Judgments }
catch { Fail "判定文件不是合法 JSON：$Judgments :: $($_.Exception.Message)" }
$items = if ($raw.PSObject.Properties.Name -contains 'items') { @($raw.items) } else { @($raw) }
if ($items.Count -eq 0) { Fail "判定文件里没有条目：$Judgments" }

$allow = @($AllowCategory | ForEach-Object { ([string]$_).Trim().ToUpperInvariant() })

$selected = @()
foreach ($it in $items) {
  $label = ([string]$it.name); if (-not $label) { $label = [string]$it.rel }
  $v = ([string]$it.verdict).Trim().ToLowerInvariant()
  if ($v -notin @('trash', 'keep', 'uncertain')) {
    Write-Host "SKIP_BAD_VERDICT: $label => '$v'（只接受 trash/keep/uncertain）"
    continue
  }
  if (-not ($v -eq 'trash' -or ($IncludeUncertain -and $v -eq 'uncertain'))) { continue }

  $cat = ([string]$it.category).Trim().ToUpperInvariant()
  if (-not $cat) {
    Write-Host "SKIP_CATEGORY: $label 缺少 category —— 类别缺失按拒绝处理（只放行 $($allow -join '/')）"
    continue
  }
  # 只认单字母 A~E，与 aggregate 的校验口径一致；'B（汇报）'、'AB' 这类一律拒绝
  if ($cat.Length -ne 1 -or $cat -notin @('A', 'B', 'C', 'D', 'E')) {
    Write-Host "SKIP_CATEGORY: $label category='$cat' 不是单字母 A~E —— 判定文件不合契约，拒绝搬移"
    continue
  }
  if ($allow -notcontains $cat) {
    Write-Host "SKIP_CATEGORY: $label category=$cat —— 本技能只清 A（调试求助）/ B（汇报界面）；娱乐或无关内容不搬。确要搬加 -AllowCategory $cat"
    continue
  }
  $selected += $it
}
if ($selected.Count -eq 0) { Write-Host 'NOTHING_TO_MOVE: 判定里没有可搬的条目'; exit 0 }

if (-not $Batch) { $Batch = Get-Date -Format 'yyyyMMdd-HHmmss' }
if ($Batch -match '[\\/]' -or $Batch -match '^\.\.') { Fail "批次名非法：$Batch" }
$batchDir = Join-Path $deletedRoot $Batch
$manifestPath = Join-Path $batchDir 'manifest.json'
if (Test-Path -LiteralPath $manifestPath) {
  Write-Host "BATCH_EXISTS: $Batch 已有 manifest，本次会追加到同一批次（不会覆盖旧记录）"
}

$plan = @(); $missing = @()
foreach ($it in $selected) {
  $rel = [string]$it.rel
  $name = [string]$it.name
  $full = $null
  if ($rel) {
    $cand = Get-InsidePath $rel
    if ($cand -and (Test-Path -LiteralPath $cand)) { $full = (Get-Item -LiteralPath $cand -Force).FullName }
    elseif ($cand) { $missing += $rel; continue }
    else { Write-Host "SKIP_OUTSIDE_ROOT: $rel"; continue }
  }
  if (-not $full -and $name) {
    $cand = Join-Path $root $name
    if (Test-Path -LiteralPath $cand) { $full = (Get-Item -LiteralPath $cand -Force).FullName }
    else {
      $hit = Get-ChildItem -LiteralPath $root -File -Force -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -eq $name -and $_.FullName -notlike "$deletedRoot\*" } | Select-Object -First 1
      if ($hit) { $full = $hit.FullName }
    }
  }
  if (-not $full) { $missing += $(if ($rel) { $rel } else { $name }); continue }
  $fi = Get-Item -LiteralPath $full -Force
  if ($fi.PSIsContainer) { $missing += $full; continue }
  if (-not $fi.FullName.StartsWith($root + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    Write-Host "SKIP_OUTSIDE_ROOT: $($fi.FullName)"; continue
  }
  $trueRel = $fi.FullName.Substring($root.Length + 1)
  if ($trueRel -like '.deleted\*') { Write-Host "SKIP_ALREADY_DELETED: $trueRel"; continue }
  $plan += [pscustomobject]@{
    FullPath  = $fi.FullName
    SourceRel = $trueRel
    Name      = $fi.Name
    Bytes     = $fi.Length
    LastWrite = $fi.LastWriteTime.ToString('s')
    Verdict   = ([string]$it.verdict).ToLowerInvariant()
    Category  = ([string]$it.category).ToUpperInvariant()
    Reason    = [string]$it.reason
  }
}

if ($missing.Count) {
  Write-Host "MISSING: $($missing.Count) 个文件没找到（跳过，其余照常）："
  $missing | ForEach-Object { Write-Host "  - $_" }
}

if ($plan.Count -eq 0) { Write-Host 'NOTHING_TO_MOVE'; exit 1 }

$totalBytes = ($plan | Measure-Object Bytes -Sum).Sum
Write-Host ("PLAN: {0} 个文件，共 {1:N1} MB -> {2}" -f $plan.Count, ($totalBytes / 1MB), $batchDir)

if (-not $Apply) {
  $plan | Select-Object @{n='Ver';e={$_.Verdict}}, @{n='Cat';e={$_.Category}}, @{n='KB';e={[math]::Round($_.Bytes/1KB)}}, Name |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Host
  Write-Host ''
  Write-Host 'DRY_RUN: 什么都没动。加 -Apply 才会真的搬。'
  exit 0
}

New-Item -ItemType Directory -Path $batchDir -Force | Out-Null
$moved = @(); $failed = @()
foreach ($p in $plan) {
  $dest = Join-Path $batchDir $p.Name
  $n = 1
  while (Test-Path -LiteralPath $dest) {
    $stem = [System.IO.Path]::GetFileNameWithoutExtension($p.Name)
    $ext = [System.IO.Path]::GetExtension($p.Name)
    $dest = Join-Path $batchDir ("{0}__{1}{2}" -f $stem, $n, $ext)
    $n++
  }
  try {
    Move-Item -LiteralPath $p.FullPath -Destination $dest -ErrorAction Stop
    $moved += [pscustomobject]@{
      SourceRel = $p.SourceRel; Name = $p.Name; MovedTo = $dest; Bytes = $p.Bytes
      LastWrite = $p.LastWrite; Verdict = $p.Verdict; Category = $p.Category
      Reason = $p.Reason; MovedAt = (Get-Date).ToString('s')
    }
  }
  catch { $failed += "$($p.Name): $($_.Exception.Message)" }
}

$manifest = $null
if (Test-Path -LiteralPath $manifestPath) {
  try { $manifest = Read-Json $manifestPath }
  catch {
    # 旧 manifest 坏了也不能丢已搬的文件记录：另存一份坏文件，再起新的
    $brokenCopy = "$manifestPath.broken-$(Get-Date -Format 'yyyyMMddHHmmss')"
    Move-Item -LiteralPath $manifestPath -Destination $brokenCopy -Force
    Write-Host "MANIFEST_BROKEN: 旧 manifest 损坏，已另存为 $brokenCopy"
  }
}
if ($null -eq $manifest) {
  $manifest = [pscustomobject]@{ Root = $root; Batch = $Batch; Created = (Get-Date).ToString('s'); Items = @() }
}
$manifest.Items = @($manifest.Items) + $moved
Write-JsonAtomic $manifestPath $manifest

$audit = Join-Path $deletedRoot 'audit.jsonl'
if (-not (Test-Path -LiteralPath $deletedRoot)) { New-Item -ItemType Directory -Path $deletedRoot -Force | Out-Null }
foreach ($m in $moved) {
  $line = [pscustomobject]@{ at = $m.MovedAt; batch = $Batch; action = 'move'; from = $m.SourceRel; to = $m.MovedTo; verdict = $m.Verdict; category = $m.Category } | ConvertTo-Json -Compress
  Add-Audit $audit $line
}

Write-Host ''
Write-Host ("MOVED: {0} 个文件 -> {1}" -f $moved.Count, $batchDir)
Write-Host "MANIFEST: $manifestPath"
if ($failed.Count) {
  Write-Host "FAILED_MOVES: $($failed.Count)"
  $failed | ForEach-Object { Write-Host "  - $_" }
  exit 1
}
Write-Host ("还原：pwsh triage.ps1 -Path `"{0}`" -Mode restore -Batch {1} -Apply" -f $root, $Batch)
exit 0
