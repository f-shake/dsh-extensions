<#
.SYNOPSIS
  screenshot-triage 的单元测试。全部在临时目录自造样本，绝不碰真实截图。

.DESCRIPTION
  pwsh -NoProfile -File tests/test-triage.ps1
  退出码：0 全绿 · 1 有失败
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$utf8 = New-Object System.Text.UTF8Encoding $false
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$scriptsRoot = Split-Path -Parent $scriptDir
$inv = Join-Path $scriptsRoot 'inventory.ps1'
$tri = Join-Path $scriptsRoot 'triage.ps1'
$rep = Join-Path $scriptsRoot 'report.ps1'

$pass = 0; $fail = @()
function Check([string]$name, [scriptblock]$body) {
  try {
    & $body
    $script:pass++
    Write-Host "  PASS  $name"
  }
  catch {
    $script:fail += "$name :: $($_.Exception.Message)"
    Write-Host "  FAIL  $name :: $($_.Exception.Message)"
  }
}
function Assert($cond, [string]$msg) { if (-not $cond) { throw $msg } }

# 1x1 透明 PNG（合法文件，读图不会报错）
$pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
function New-FakeShot([string]$Dir, [string]$Name) {
  [System.IO.File]::WriteAllBytes((Join-Path $Dir $Name), [Convert]::FromBase64String($pngB64))
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("shot-triage-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
Write-Host "SANDBOX: $tmp"
Write-Host ''

try {
  # ── inventory ────────────────────────────────────────────────
  Write-Host '[inventory]'
  New-FakeShot $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'
  New-FakeShot $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-55-30.png'
  New-FakeShot $tmp 'Snipaste_FZ-PC_DeepSeek — 调试_2026-11-05_20-10-00.png'
  New-FakeShot $tmp 'Snipaste_FZ-WORK_Spatial Query_2026-11-06_09-00-00.png'
  [System.IO.File]::WriteAllText((Join-Path $tmp 'not-a-screenshot.png'), 'x', $utf8)  # 空壳，仍算图
  [System.IO.File]::WriteAllText((Join-Path $tmp 'readme.txt'), 'x', $utf8)

  $invFile = Join-Path $tmp 'inv.json'
  & pwsh -NoProfile -File $inv -Path $tmp -Format json -OutFile $invFile | Out-Null
  $j = [System.IO.File]::ReadAllText($invFile, $utf8) | ConvertFrom-Json

  Check '只统计图片，忽略 .txt' { Assert ($j.Total -eq 5) "期望 5 张，实到 $($j.Total)" }
  Check '解析出机器名' {
    $pc = @($j.Items | Where-Object { $_.Machine -eq 'FZ-PC' })
    Assert ($pc.Count -eq 3) "期望 FZ-PC 3 张，实到 $($pc.Count)"
  }
  Check '解析出窗口标题（不含机器名前缀）' {
    $t = @($j.Items | Where-Object { $_.Title -eq '微信' })
    Assert ($t.Count -eq 2) "期望 2 张标题为「微信」，实到 $($t.Count)"
    $leak = @($j.Items | Where-Object { $_.Title -like 'FZ-*' })
    Assert ($leak.Count -eq 0) "机器名混进了标题：$($leak[0].Title)"
  }
  Check '时间戳来自文件名而非 mtime' {
    # 本地时区下解析（Snipaste 写的是本机时间，不做 UTC 换算）
    $x = @($j.Items | Where-Object { $_.Name -like '*18-54-01*' })[0]
    $ts = ([datetime]$x.Timestamp).ToString('yyyy-MM-dd HH:mm:ss')
    Assert ($ts -eq '2026-11-05 18:54:01') "时间戳错：$ts"
  }
  Check '未解析出时间的回落到 mtime' {
    $raw = @($j.Items | Where-Object { $_.Name -eq 'not-a-screenshot.png' })[0]
    Assert ($raw.ParsedOk -eq $false) '不带日期后缀的文件应标记 ParsedOk=false'
    $fi = Get-Item -LiteralPath (Join-Path $tmp 'not-a-screenshot.png') -Force
    Assert (([datetime]$raw.Timestamp) -eq $fi.LastWriteTime) "回落时间不等于 mtime：$($raw.Timestamp) vs $($fi.LastWriteTime)"
  }
  Check '默认命名（无机器段）不把日期当机器名' {
    $nm = 'Snipaste_2026-11-05_18-54-01.png'
    New-FakeShot $tmp $nm
    $f5 = Join-Path $tmp 'inv5.json'
    & pwsh -NoProfile -File $inv -Path $tmp -Format json -OutFile $f5 | Out-Null
    $j5 = [System.IO.File]::ReadAllText($f5, $utf8) | ConvertFrom-Json
    $x = @($j5.Items | Where-Object { $_.Name -eq $nm })[0]
    Assert ($x.Machine -eq '') "机器名被误判成日期：'$($x.Machine)'"
    Assert ($x.Title -eq '') "标题应为空串，实到 '$($x.Title)'"
    Assert ($x.ParsedOk -eq $true) '时间段应能解析（ParsedOk 应 true）'
    Remove-Item -LiteralPath $f5 -Force
    Remove-Item -LiteralPath (Join-Path $tmp $nm) -Force
  }
  Check '来源分类识别 AI 对话' {
    $a = @($j.Items | Where-Object { $_.Title -match 'DeepSeek' })[0]
    Assert ($a.SourceKind -eq 'ai-chat') "分类错：$($a.SourceKind)"
  }
  Check '来源分类识别聊天软件' {
    $c = @($j.Items | Where-Object { $_.Title -eq '微信' })[0]
    Assert ($c.SourceKind -eq 'chat') "分类错：$($c.SourceKind)"
  }
  Check '20 分钟内同机器归同簇' {
    $g = @($j.Clusters | Where-Object { $_.Count -eq 2 })
    Assert ($g.Count -eq 1) "期望恰好 1 个含 2 张的簇，实到 $($g.Count)"
    Assert ($g[0].Start -match '18:54' -and $g[0].End -match '18:55') "那个 2 张的簇不是 18:54/18:55 那两张：$($g[0].Start)–$($g[0].End)"
  }
  Check '跨机器不归同簇' {
    $work = @($j.Items | Where-Object { $_.Machine -eq 'FZ-WORK' })[0]
    $pc18 = @($j.Items | Where-Object { $_.Name -like '*18-55-30*' })[0]
    Assert ($work.Cluster -ne $pc18.Cluster) 'FZ-WORK 与 FZ-PC 被归进了同一簇'
  }

  # ── move: dry-run 不动文件 ───────────────────────────────────
  Write-Host '[move / dry-run]'
  $judg = @(
    @{ name = 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'; verdict = 'trash'; category = 'A'; reason = '调试现场' }
    @{ name = 'Snipaste_FZ-PC_微信_2026-11-05_18-55-30.png'; verdict = 'keep'; category = 'C'; reason = '凭证' }
    @{ name = 'Snipaste_FZ-PC_DeepSeek — 调试_2026-11-05_20-10-00.png'; verdict = 'trash'; category = 'A'; reason = '发给 AI 求助' }
    @{ name = 'Snipaste_FZ-WORK_Spatial Query_2026-11-06_09-00-00.png'; verdict = 'uncertain'; category = 'E'; reason = '看不清' }
    @{ name = '不存在的文件.png'; verdict = 'trash'; category = 'A'; reason = '缺失样本' }
  )
  $judgFile = Join-Path $tmp 'judgments.json'
  [System.IO.File]::WriteAllText($judgFile, (@{ items = $judg } | ConvertTo-Json -Depth 5), $utf8)

  $before = @(Get-ChildItem -LiteralPath $tmp -File | Select-Object -ExpandProperty Name | Sort-Object)
  $out = & pwsh -NoProfile -File $tri -Path $tmp -Judgments $judgFile -Batch 'B1'
  $after = @(Get-ChildItem -LiteralPath $tmp -File | Select-Object -ExpandProperty Name | Sort-Object)
  Check 'dry-run 不移动任何文件' { Assert (($before -join '|') -eq ($after -join '|')) '目录内容变了' }
  Check 'dry-run 报告只有 2 个待搬' { Assert (($out -join [Environment]::NewLine) -match 'PLAN: 2 个文件') "输出不符`n$($out -join [Environment]::NewLine)" }
  Check 'dry-run 报出缺失文件' { Assert (($out -join [Environment]::NewLine) -match 'MISSING: 1') '没报 MISSING' }
  Check 'dry-run 不创建 .deleted' { Assert (-not (Test-Path (Join-Path $tmp '.deleted'))) '.deleted 被创建了' }

  # ── move: apply ─────────────────────────────────────────────
  Write-Host '[move / apply]'
  & pwsh -NoProfile -File $tri -Path $tmp -Judgments $judgFile -Batch 'B1' -Apply | Out-Null
  $deleted = Join-Path $tmp '.deleted\B1'
  Check 'trash 的 2 张被搬走' {
    Assert (Test-Path (Join-Path $deleted 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png')) '微信截图没搬'
    Assert (Test-Path (Join-Path $deleted 'Snipaste_FZ-PC_DeepSeek — 调试_2026-11-05_20-10-00.png')) 'DeepSeek 截图没搬'
  }
  Check 'keep 的留在原地' {
    Assert (Test-Path (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-55-30.png')) 'keep 被搬走了'
  }
  Check 'uncertain 的留在原地' {
    Assert (Test-Path (Join-Path $tmp 'Snipaste_FZ-WORK_Spatial Query_2026-11-06_09-00-00.png')) 'uncertain 被搬走了'
  }
  Check 'manifest 记录原相对路径' {
    $m = [System.IO.File]::ReadAllText((Join-Path $deleted 'manifest.json'), $utf8) | ConvertFrom-Json
    Assert (@($m.Items).Count -eq 2) "manifest 条目数错：$(@($m.Items).Count)"
    Assert (@($m.Items)[0].SourceRel -notmatch '\.deleted') 'SourceRel 不该含 .deleted'
  }
  Check 'audit.jsonl 追加了 2 行' {
    $lines = @(Get-Content -LiteralPath (Join-Path $tmp '.deleted\audit.jsonl') -Encoding utf8 | Where-Object { $_.Trim() })
    Assert ($lines.Count -eq 2) "审计行数错：$($lines.Count)"
  }
  Check '重复 Apply 不冲掉 manifest' {
    & pwsh -NoProfile -File $tri -Path $tmp -Judgments $judgFile -Batch 'B1' -Apply | Out-Null
    $m = [System.IO.File]::ReadAllText((Join-Path $deleted 'manifest.json'), $utf8) | ConvertFrom-Json
    Assert (@($m.Items).Count -eq 2) "manifest 被覆盖成 $(@($m.Items).Count) 条"
  }

  # ── list ────────────────────────────────────────────────────
  Write-Host '[list]'
  $lst = & pwsh -NoProfile -File $tri -Path $tmp -Mode 'list'
  Check 'list 报出批次 B1' { Assert (($lst -join [Environment]::NewLine) -match 'B1') '没列出 B1' }

  # ── restore ─────────────────────────────────────────────────
  Write-Host '[restore]'
  $dry = & pwsh -NoProfile -File $tri -Path $tmp -Mode 'restore' -Batch 'B1'
  Check 'restore dry-run 不动文件' {
    Assert (Test-Path (Join-Path $deleted 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png')) 'dry-run 就把文件搬回去了'
  }
  & pwsh -NoProfile -File $tri -Path $tmp -Mode 'restore' -Batch 'B1' -Apply | Out-Null
  Check 'restore 把文件放回原路径' {
    Assert (Test-Path (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png')) '微信截图没还原'
    Assert (Test-Path (Join-Path $tmp 'Snipaste_FZ-PC_DeepSeek — 调试_2026-11-05_20-10-00.png')) 'DeepSeek 截图没还原'
  }
  Check 'restore 后 .deleted 里没有残留图' {
    $left = @(Get-ChildItem -LiteralPath $deleted -File | Where-Object { $_.Extension -eq '.png' })
    Assert ($left.Count -eq 0) "还剩 $($left.Count) 张"
  }

  # ── 安全性 ──────────────────────────────────────────────────
  Write-Host '[safety]'
  $badFile = Join-Path $tmp 'bad.json'
  [System.IO.File]::WriteAllText($badFile, '{"items":[{"name":"Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png","verdict":"delete_forever"}]}', $utf8)
  $badOut = & pwsh -NoProfile -File $tri -Path $tmp -Judgments $badFile -Batch 'B9' -Apply
  Check '非法 verdict 被拒绝' {
    Assert (($badOut -join [Environment]::NewLine) -match 'SKIP_BAD_VERDICT') '没拒绝非法 verdict'
    Assert (-not (Test-Path (Join-Path $tmp '.deleted\B9'))) '非法 verdict 竟然创建了批次目录'
  }
  Check '路径越权被挡住（rel 指向根外且文件真实存在）' {
    $outsideFile = Join-Path (Split-Path -Parent $tmp) '外面.png'
    New-FakeShot (Split-Path -Parent $tmp) '外面.png'
    $evil = @{ items = @(@{ rel = '..\外面.png'; verdict = 'trash'; category = 'A' }) }
    $ef = Join-Path $tmp 'evil.json'
    [System.IO.File]::WriteAllText($ef, ($evil | ConvertTo-Json -Depth 5), $utf8)
    $eOut = & pwsh -NoProfile -File $tri -Path $tmp -Judgments $ef -Batch 'BX' -Apply
    Assert (($eOut -join [Environment]::NewLine) -match 'SKIP_OUTSIDE_ROOT') "没走越界守卫`n$($eOut -join [Environment]::NewLine)"
    Assert (Test-Path $outsideFile) '根外文件被搬走了'
    Remove-Item -LiteralPath $outsideFile -Force -ErrorAction SilentlyContinue
  }
  Check '缺 category 的 trash 被拒绝（不做无类别放行）' {
    $nf = Join-Path $tmp 'no-cat.json'
    [System.IO.File]::WriteAllText($nf, '{"items":[{"name":"Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png","verdict":"trash"}]}', $utf8)
    $nOut = & pwsh -NoProfile -File $tri -Path $tmp -Judgments $nf -Batch 'BNC' -Apply
    Assert (($nOut -join [Environment]::NewLine) -match 'SKIP_CATEGORY') '空 category 竟然没被拒绝'
    Assert (Test-Path (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png')) '空 category 的文件被搬走了'
    Assert (-not (Test-Path (Join-Path $tmp '.deleted\BNC'))) '空 category 竟然创建了批次目录'
  }
  Check 'restore 拒绝清单里的越界路径' {
    $evilBatch = Join-Path $tmp '.deleted\BESC'
    New-Item -ItemType Directory -Path $evilBatch -Force | Out-Null
    $payload = Join-Path $evilBatch 'esc.png'
    New-FakeShot $evilBatch 'esc.png'
    $escaped = Join-Path (Split-Path -Parent $tmp) 'escaped.png'
    Remove-Item -LiteralPath $escaped -Force -ErrorAction SilentlyContinue
    $mf = [pscustomobject]@{
      Root = $tmp; Batch = 'BESC'; Created = '2026-01-01T00:00:00'; Items = @(
        [pscustomobject]@{ SourceRel = '..\..\escaped.png'; Name = 'esc.png'; MovedTo = $payload; Bytes = 70; Verdict = 'trash'; Category = 'A' }
      )
    }
    [System.IO.File]::WriteAllText((Join-Path $evilBatch 'manifest.json'), ($mf | ConvertTo-Json -Depth 6), $utf8)
    $rOut = & pwsh -NoProfile -File $tri -Path $tmp -Mode restore -Batch 'BESC' -Apply
    Assert (-not (Test-Path $escaped)) '越界路径把文件写到了根目录外'
    Assert (Test-Path $payload) '越界条目不该动原文件'
    Assert (($rOut -join [Environment]::NewLine) -match '拒绝还原') '没报拒绝'
    Remove-Item -LiteralPath $evilBatch -Recurse -Force -ErrorAction SilentlyContinue
  }
  Check '-Names 逗号串能精确还原指定文件' {
    $two = @('Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png', 'Snipaste_FZ-PC_DeepSeek — 调试_2026-11-05_20-10-00.png')
    $njf = Join-Path $tmp 'nj.json'
    [System.IO.File]::WriteAllText($njf, (@{ items = @(
          @{ name = $two[0]; verdict = 'trash'; category = 'A'; reason = '0' }
          @{ name = $two[1]; verdict = 'trash'; category = 'A'; reason = '1' }
        ) } | ConvertTo-Json -Depth 5), $utf8)
    & pwsh -NoProfile -File $tri -Path $tmp -Judgments $njf -Batch 'BN' -Apply | Out-Null
    # 单串逗号形式（-File 调用时 PowerShell 不会拆成数组，靠脚本自己 split）
    $nOut = & pwsh -NoProfile -File $tri -Path $tmp -Mode restore -Batch 'BN' -Names ($two -join ',') -Apply
    Assert (($nOut -join [Environment]::NewLine) -match 'RESTORE_FILTER: 指定 2 个，命中 2 个') "逗号串没拆开`n$($nOut -join [Environment]::NewLine)"
    foreach ($n in $two) { Assert (Test-Path (Join-Path $tmp $n)) "没还原：$n" }
  }
  Check 'restore -Force 目标已存在时改名而不崩' {
    $one = 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'
    $fjf = Join-Path $tmp 'fj.json'
    [System.IO.File]::WriteAllText($fjf, (@{ items = @(@{ name = $one; verdict = 'trash'; category = 'A'; reason = 'f' }) } | ConvertTo-Json -Depth 5), $utf8)
    & pwsh -NoProfile -File $tri -Path $tmp -Judgments $fjf -Batch 'BF' -Apply | Out-Null
    New-FakeShot $tmp $one   # 制造「目标已存在」
    $fOut = & pwsh -NoProfile -File $tri -Path $tmp -Mode restore -Batch 'BF' -Apply -Force
    Assert (($fOut -join [Environment]::NewLine) -match 'RESTORED: 1') "-Force 还原失败`n$($fOut -join [Environment]::NewLine)"
    $renamed = @(Get-ChildItem -LiteralPath $tmp -File -Force | Where-Object { $_.Name -like '*.restored*' })
    Assert ($renamed.Count -eq 1) "期望 1 个 .restored 文件，实到 $($renamed.Count)"
  }
  Check 'restore -Force 对子目录里的同名文件也生效' {
    $sub = Join-Path $tmp 'sub'
    New-Item -ItemType Directory -Path $sub -Force | Out-Null
    New-FakeShot $sub 'nested.png'
    $sjf = Join-Path $tmp 'sj.json'
    [System.IO.File]::WriteAllText($sjf, (@{ items = @(@{ rel = 'sub\nested.png'; verdict = 'trash'; category = 'A'; reason = 'n' }) } | ConvertTo-Json -Depth 5), $utf8)
    & pwsh -NoProfile -File $tri -Path $tmp -Judgments $sjf -Batch 'BS' -Apply | Out-Null
    New-FakeShot $sub 'nested.png'
    $sOut = & pwsh -NoProfile -File $tri -Path $tmp -Mode restore -Batch 'BS' -Apply -Force
    Assert (($sOut -join [Environment]::NewLine) -match 'RESTORED: 1') "子目录 -Force 还原失败`n$($sOut -join [Environment]::NewLine)"
    $renamed = @(Get-ChildItem -LiteralPath $sub -File -Force | Where-Object { $_.Name -like 'nested.restored*.png' })
    Assert ($renamed.Count -eq 1) '子目录里的 .restored 文件没落在同一目录'
  }
  # category 白名单：这是 2026-11-14 误搬娱乐图的修复，必须钉住
  Check 'D 类即使 verdict=trash 也被拒绝' {
    $df = Join-Path $tmp 'd-cat.json'
    [System.IO.File]::WriteAllText($df, (@{ items = @(
        @{ name = 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'; verdict = 'trash'; category = 'D'; reason = '娱乐截帧' }
      ) } | ConvertTo-Json -Depth 5), $utf8)
    $dOut = & pwsh -NoProfile -File $tri -Path $tmp -Judgments $df -Batch 'BD' -Apply
    Assert (($dOut -join [Environment]::NewLine) -match 'SKIP_CATEGORY') '没拒绝 D 类'
    Assert (Test-Path (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png')) 'D 类被搬走了'
    Assert (-not (Test-Path (Join-Path $tmp '.deleted\BD'))) 'D 类竟然创建了批次目录'
  }
  Check 'C/E 类默认也被拒绝' {
    foreach ($c in @('C', 'E')) {
      $cf = Join-Path $tmp "cat-$c.json"
      [System.IO.File]::WriteAllText($cf, (@{ items = @(
          @{ name = 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'; verdict = 'trash'; category = $c }
        ) } | ConvertTo-Json -Depth 5), $utf8)
      $cOut = & pwsh -NoProfile -File $tri -Path $tmp -Judgments $cf -Batch "BC$c" -Apply
      Assert (($cOut -join [Environment]::NewLine) -match 'SKIP_CATEGORY') "$c 类没被拒绝"
      Assert (Test-Path (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png')) "$c 类被搬走了"
    }
  }
  Check '-AllowCategory D 显式放行后才搬' {
    $af = Join-Path $tmp 'allow.json'
    [System.IO.File]::WriteAllText($af, (@{ items = @(
        @{ name = 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'; verdict = 'trash'; category = 'D'; reason = '显式放行' }
      ) } | ConvertTo-Json -Depth 5), $utf8)
    & pwsh -NoProfile -File $tri -Path $tmp -Judgments $af -Batch 'BA' -AllowCategory D -Apply | Out-Null
    Assert (Test-Path (Join-Path $tmp '.deleted\BA\Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png')) '显式放行后仍没搬'
    & pwsh -NoProfile -File $tri -Path $tmp -Mode restore -Batch 'BA' -Apply | Out-Null
    Assert (Test-Path (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png')) '还原失败'
  }

  # ── 复核轮次补的回归用例 ────────────────────────────────────
  Write-Host '[regress]'
  $tmp2 = Join-Path $tmp 'rt2'
  New-Item -ItemType Directory -Path $tmp2 -Force | Out-Null

  Check '无标题段的文件名仍能解析机器名与时间' {
    New-FakeShot $tmp2 'Snipaste_FZ-PC_2026-11-02_16-36-31.png'
    $f2 = Join-Path $tmp2 'inv2.json'
    & pwsh -NoProfile -File $inv -Path $tmp2 -Format json -OutFile $f2 | Out-Null
    $j2 = [System.IO.File]::ReadAllText($f2, $utf8) | ConvertFrom-Json
    $x = @($j2.Items)[0]
    Assert ($x.Machine -eq 'FZ-PC') "机器名没解析出来：'$($x.Machine)'"
    Assert ($x.Title -eq '') "无标题段时 Title 应为空，实到 '$($x.Title)'"
    Assert ($x.ParsedOk -eq $true) '时间段应该解析成功'
    Remove-Item -LiteralPath (Join-Path $tmp2 'Snipaste_FZ-PC_2026-11-02_16-36-31.png') -Force
    Remove-Item -LiteralPath $f2 -Force
  }

  Check 'category 写成 B（汇报）这类非单字母被拒' {
    New-FakeShot $tmp2 'Snipaste_FZ-PC_x_2026-11-02_10-00-00.png'
    $jf = Join-Path $tmp2 'cat-long.json'
    [System.IO.File]::WriteAllText($jf, (@{ items = @(
          @{ name = 'Snipaste_FZ-PC_x_2026-11-02_10-00-00.png'; verdict = 'trash'; category = 'B（汇报）' }
        ) } | ConvertTo-Json -Depth 4), $utf8)
    $o = & pwsh -NoProfile -File $tri -Path $tmp2 -Judgments $jf -Batch R1 -Apply
    Assert (($o -join [Environment]::NewLine) -match '不是单字母') '没拒绝非单字母 category'
    Assert (Test-Path (Join-Path $tmp2 'Snipaste_FZ-PC_x_2026-11-02_10-00-00.png')) '文件被搬走了'
  }

  Check '-Force 同名还原会加 -2 后缀（一次调用内撞名）' {
    # 一个批次里两条同名 SourceRel、来源是两个不同文件，一次 restore 内必然撞名
    $d = Join-Path $tmp2 '.deleted\F3'
    New-Item -ItemType Directory -Path $d -Force | Out-Null
    New-FakeShot $d 'a.png'
    New-FakeShot $d 'b.png'
    $mk = { param($src) [pscustomobject]@{
        SourceRel = 'same.png'; Name = 'same.png'; MovedTo = (Join-Path $d $src)
        Bytes = 68; LastWrite = ''; Verdict = 'trash'; Category = 'A'; Reason = ''
      } }
    $mf = [pscustomobject]@{
      Root = $tmp2; Batch = 'F3'; Created = (Get-Date).ToString('s')
      Items = @((& $mk 'a.png'), (& $mk 'b.png'))
    }
    [System.IO.File]::WriteAllText((Join-Path $d 'manifest.json'), ($mf | ConvertTo-Json -Depth 6), $utf8)
    New-FakeShot $tmp2 'same.png'
    & pwsh -NoProfile -File $tri -Path $tmp2 -Mode restore -Batch F3 -Apply -Force | Out-Null
    $restored = @(Get-ChildItem $tmp2 -File | Where-Object { $_.Name -like 'same.restored*' })
    Assert ($restored.Count -eq 2) "期望 2 份 .restored 副本，实到 $($restored.Count)"
    Assert (@($restored | Where-Object { $_.Name -match '\.restored\d{6}-\d+\.png$' }).Count -eq 1) `
      "没有出现 -2 后缀：$(($restored.Name) -join ',')"
  }

  Check '-IncludeDeleted 能扫到 .deleted 批次里的图' {
    $dz = Join-Path $tmp2 '.deleted\ZZ'
    New-Item -ItemType Directory -Path $dz -Force | Out-Null
    New-FakeShot $dz 'Snipaste_FZ-PC_zz_2026-11-02_11-11-11.png'
    $f3 = Join-Path $tmp2 'inv3.json'
    & pwsh -NoProfile -File $inv -Path $tmp2 -Format json -OutFile $f3 -IncludeDeleted | Out-Null
    $j3 = [System.IO.File]::ReadAllText($f3, $utf8) | ConvertFrom-Json
    $inDel = @($j3.Items | Where-Object { $_.RelPath -like '.deleted\*' })
    Assert ($inDel.Count -ge 1) '没扫到 .deleted 里的图'
    # 不加开关时不应扫到
    $f4 = Join-Path $tmp2 'inv4.json'
    & pwsh -NoProfile -File $inv -Path $tmp2 -Format json -OutFile $f4 | Out-Null
    $j4 = [System.IO.File]::ReadAllText($f4, $utf8) | ConvertFrom-Json
    Assert (@($j4.Items | Where-Object { $_.RelPath -like '.deleted\*' }).Count -eq 0) '默认不该扫 .deleted'
    Remove-Item -LiteralPath $f3 -Force
    Remove-Item -LiteralPath $f4 -Force
  }

  # ── aggregate ───────────────────────────────────────────────
  Write-Host '[aggregate]'
  $agg = Join-Path $scriptsRoot 'aggregate.ps1'
  $f1 = Join-Path $tmp 'a1.json'
  $f2 = Join-Path $tmp 'a2.json'
  # 第一份：正常两条
  [System.IO.File]::WriteAllText($f1, (@{ items = @(
      @{ path = (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'); verdict = 'trash'; category = 'D'; confidence = 'high'; reason = 'x' }
      @{ path = (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-55-30.png'); verdict = 'keep'; category = 'C'; confidence = 'low'; reason = 'y' }
    ) } | ConvertTo-Json -Depth 6), $utf8)
  # 第二份：带 markdown json 围栏 + 一条重复 + 一条越界 + 一条非法 verdict
  $bt3 = [string][char]96 + [char]96 + [char]96   # 三个反引号，避免直接写进源码
  $fenced = $bt3 + 'json' + [Environment]::NewLine + (@{ items = @(
      @{ path = (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'); verdict = 'trash'; category = 'D' }
      @{ path = 'C:\Windows\System32\越界.png'; verdict = 'trash'; category = 'A' }
      @{ path = (Join-Path $tmp 'Snipaste_FZ-WORK_Spatial Query_2026-11-06_09-00-00.png'); verdict = 'nuke'; category = 'E' }
    ) } | ConvertTo-Json -Depth 6) + [Environment]::NewLine + $bt3
  [System.IO.File]::WriteAllText($f2, $fenced, $utf8)

  $aggOut = Join-Path $tmp 'agg.json'
  # 进程内直接调用，避免嵌套引号把变量名啃掉；数组参数按逗号传
  $aggMsg = & $agg -Path $tmp -Inputs $f1, $f2 -OutFile $aggOut 6>&1 2>&1
  Check 'aggregate 剥掉 markdown 围栏' { Assert (($aggMsg -join [Environment]::NewLine) -match 'WROTE') "合并失败 $($aggMsg -join ' | ')" }
  Check 'aggregate 去重 + 跳过越界 + 拒绝非法 verdict' {
    $m = [System.IO.File]::ReadAllText($aggOut, $utf8) | ConvertFrom-Json
    Assert (@($m.items).Count -eq 2) "期望 2 条，实到 $(@($m.items).Count)"
    Assert (($aggMsg -join [Environment]::NewLine) -match 'DEDUP') '没报 DEDUP'
    Assert (($aggMsg -join [Environment]::NewLine) -match 'SKIP_OUTSIDE_ROOT') '没报越界'
    Assert (($aggMsg -join [Environment]::NewLine) -match 'SKIP_BAD_VERDICT') '没报非法 verdict'
  }
  Check 'aggregate 输出 rel 相对路径且不含根' {
    $m = [System.IO.File]::ReadAllText($aggOut, $utf8) | ConvertFrom-Json
    Assert (-not (@($m.items)[0].rel -match [regex]::Escape($tmp))) "rel 仍含绝对路径：$(@($m.items)[0].rel)"
  }
  Check 'aggregate -RequireAll 能查出漏判' {
    $msg = & $agg -Path $tmp -Inputs $f1 -OutFile (Join-Path $tmp 'agg2.json') -RequireAll 6>&1 2>&1
    Assert (($msg -join [Environment]::NewLine) -match 'MISSING_JUDGMENT') '没查出漏判'
  }
  Check 'aggregate 拒绝没有 path/name 的条目' {
    $np = Join-Path $tmp 'nopath.json'
    [System.IO.File]::WriteAllText($np, '{"items":[{"verdict":"trash","category":"A"}]}', $utf8)
    $npOut = & $agg -Path $tmp -Inputs $np -OutFile (Join-Path $tmp 'agg3.json') 6>&1 2>&1
    Assert (($npOut -join [Environment]::NewLine) -match 'SKIP_NO_PATH') '没报 SKIP_NO_PATH'
  }
  Check 'aggregate 把文件名里的时间带进 timestamp' {
    $tf = Join-Path $tmp 'ts.json'
    [System.IO.File]::WriteAllText($tf, (@{ items = @(
          @{ path = (Join-Path $tmp 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'); verdict = 'trash'; category = 'A' }
        ) } | ConvertTo-Json -Depth 5), $utf8)
    & $agg -Path $tmp -Inputs $tf -OutFile (Join-Path $tmp 'agg4.json') 6>&1 2>&1 | Out-Null
    $m = [System.IO.File]::ReadAllText((Join-Path $tmp 'agg4.json'), $utf8) | ConvertFrom-Json
    $tsRaw = @($m.items)[0].timestamp
    # ConvertFrom-Json 会把 ISO 时间自动转成 DateTime，两种形态都要认
    $tsText = if ($tsRaw -is [datetime]) { $tsRaw.ToString('yyyy-MM-dd') } else { [string]$tsRaw }
    Assert ($tsText -match '2026-11-05') "timestamp 缺失或错：$tsRaw"
  }

  # ── report ─────────────────────────────────────────────────
  Write-Host '[report]'
  Check 'report 按日期分组且不把 D 类算进「将搬移」' {
    $rf = Join-Path $tmp 'rep.json'
    [System.IO.File]::WriteAllText($rf, (@{ items = @(
          @{ name = 'Snipaste_FZ-PC_微信_2026-11-05_18-54-01.png'; verdict = 'trash'; category = 'A'; confidence = 'high'; reason = '调试现场' }
          @{ name = 'Snipaste_FZ-PC_微信_2026-11-05_18-55-30.png'; verdict = 'trash'; category = 'D'; confidence = 'high'; reason = '娱乐截帧' }
        ) } | ConvertTo-Json -Depth 5), $utf8)
    $rOut = Join-Path $tmp '清单.md'
    & $rep -Path $tmp -Judgments $rf -OutFile $rOut 6>&1 2>&1 | Out-Null
    $md = [System.IO.File]::ReadAllText($rOut, $utf8)
    Assert ($md -match '### 2026-11-05') '没有按日期分组'
    Assert ($md -match '将搬移 1') "头行计数错`n$($md.Substring(0, 300))"
    Assert ($md -match 'trash 但不会搬') '没把 D 类单列'
  }
}
finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
if ($fail.Count -eq 0) { Write-Host "ALL GREEN: $pass 项通过"; exit 0 }
Write-Host "FAILED: $($fail.Count) / $($pass + $fail.Count)"
$fail | ForEach-Object { Write-Host "  - $_" }
exit 1
