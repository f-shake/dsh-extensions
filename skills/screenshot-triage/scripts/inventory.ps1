<#
.SYNOPSIS
  截图清点 + 簇分组。只读文件名/时间/属性，绝不打开图片（不触发 OneDrive 下载）。

.DESCRIPTION
  输出 JSON 供 agent 交给识图子智能体；同时打印一张可读分组表。

  分组是给"人"看的提示，不是判定结果。真正的判定必须逐张识图。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Path,
  [string]$Format = 'json',          # json | table
  [int]$GapMinutes = 20,             # 同簇时间差阈值
  [switch]$IncludeDeleted,           # 是否把 .deleted 里的也算进来
  [string]$OutFile
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# 扫描深度：顶层 + 一级子目录（与 aggregate -RequireAll 共用同一口径）。
# -IncludeDeleted 只多扫 <Root>\.deleted 下的所有层级（批次目录在第二层，浅扫够不着），不改其它地方的深度。
function Get-AllPng {
  param([string]$Root)
  $isImg = { $_.Extension -match '^\.(png|jpg|jpeg|webp|bmp)$' }
  $dirs = @(Get-Item -LiteralPath $Root) + @(Get-ChildItem -LiteralPath $Root -Directory -Force | Where-Object { $_.Name -ne '.deleted' })
  foreach ($d in $dirs) {
    Get-ChildItem -LiteralPath $d.FullName -File -Force | Where-Object -FilterScript { & $isImg }
  }
  if ($IncludeDeleted) {
    $del = Join-Path $Root '.deleted'
    if (Test-Path -LiteralPath $del) {
      Get-ChildItem -LiteralPath $del -File -Force -Recurse | Where-Object -FilterScript { & $isImg }
    }
  }
}

# 从文件名解析：Snipaste_<机器>_<窗口标题>_<yyyy-MM-dd>_<HH-mm-ss>.png
# 机器名与时间段分开取：没有标题段（Snipaste_机器_日期_时间.png）时机器名照样能拿到。
function Parse-Shot {
  param([System.IO.FileInfo]$File)
  $base = $File.BaseName
  $machine = ''; $title = ''; $ts = $null; $parsed = $false
  if ($base -match '^Snipaste_(?<machine>[^_]+)_(?<rest>.+)$') {
    $machine = $Matches['machine']
    $rest = $Matches['rest']
    # Snipaste 默认模板 Snipaste_<日期>_<时间>.png 没有机器段，这里会把日期误当机器名
    if ($machine -match '^\d{4}-\d{2}-\d{2}$') { $rest = "$machine" + '_' + $rest; $machine = '' }
    if ($rest -match '^(?<title>.*?)_?(?<date>\d{4}-\d{2}-\d{2})_(?<h>\d{2})-(?<m>\d{2})-(?<s>\d{2})$') {
      $title = $Matches['title']
      $ts = [datetime]::ParseExact("$($Matches['date']) $($Matches['h']):$($Matches['m']):$($Matches['s'])",
        'yyyy-MM-dd HH:mm:ss', [cultureinfo]::InvariantCulture)
      $parsed = $true
    }
    else { $title = $rest }
  }
  else { $title = $base }
  if (-not $parsed) { $ts = $File.LastWriteTime }
  [pscustomobject]@{ Machine = $machine; Title = $title; Timestamp = $ts; ParsedOk = $parsed }
}

# 来源类型：仅作为分组提示，供人工/agent 决定先看哪簇
function Get-SourceKind {
  param([string]$Title, [string]$Machine)
  if (-not $Title) { return 'unknown' }
  $t = $Title
  if ($t -match '(?i)deepseek|cursor|claude|chatgpt|\bgpt|kimi|通义|豆包|文心|copilot|windsurf|codex|trae') { return 'ai-chat' }
  if ($t -match '(?i)cmd\.exe|powershell|pwsh|windows terminal|bash|tmux|root@|\.ssh') { return 'terminal' }
  if ($t -match '(?i)visual studio|\bvscode\b|\bcode\b|navicat|workbench|dbeaver|inprivate|devtools|浏览器|browser') { return 'dev-tool' }
  if ($t -match '(?i)微信|wechat|qq|钉钉|飞书|teams|企业微信') { return 'chat' }
  if ($t -match '(?i)bilibili|哔哩哔哩|youtube|爱奇艺|腾讯视频|\.mp4|\.mkv|potplayer|vlc|mpv') { return 'media' }
  if ($t -match '(?i)\.docx?|\.xlsx?|\.pptx?|word|excel|powerpoint') { return 'office' }
  if ($t -match '(?i)spatial|geogrid|passlet|工作区|数据包|控规|语料|项目|智能体|系统管理') { return 'work-system' }
  return 'other'
}

if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
  Write-Host "FAILED: 目录不存在：$Path"
  exit 2
}
$root = (Resolve-Path -LiteralPath $Path).Path.TrimEnd('\')
$files = Get-AllPng -Root $root
$shots = foreach ($f in $files) {
  $p = Parse-Shot -File $f
  [pscustomobject]@{
    Path       = $f.FullName
    RelPath    = $f.FullName.Substring($root.Length + 1)
    Name       = $f.Name
    Bytes      = $f.Length
    Timestamp  = $p.Timestamp
    Machine    = $p.Machine
    Title      = $p.Title
    ParsedOk   = $p.ParsedOk
    SourceKind = Get-SourceKind -Title $p.Title -Machine $p.Machine
    # 4194304 = FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS：OneDrive 仅云端，打开会触发下载
    CloudOnly  = [bool]($f.Attributes -band 4194304)
  }
}
$shots = @($shots | Sort-Object Timestamp)

# 分组：同机器 + 时间间隙 <= GapMinutes 归为同簇
$clusterId = 0; $prev = $null
for ($i = 0; $i -lt $shots.Count; $i++) {
  $s = $shots[$i]
  $newCluster = $true
  if ($null -ne $prev) {
    $dt = ($s.Timestamp - $prev.Timestamp).TotalMinutes
    if ($s.Machine -eq $prev.Machine -and $dt -le $GapMinutes -and $dt -ge 0) { $newCluster = $false }
  }
  if ($newCluster) { $clusterId++ }
  $s | Add-Member -NotePropertyName Cluster -NotePropertyValue ('C{0:D3}' -f $clusterId) -Force
  $prev = $s
}

$result = [pscustomobject]@{
  Root            = $root
  GeneratedAt     = (Get-Date).ToString('s')
  Total           = $shots.Count
  CloudOnlyCount  = @($shots | Where-Object CloudOnly).Count
  LocalCount      = @($shots | Where-Object { -not $_.CloudOnly }).Count
  GapMinutes      = $GapMinutes
  Clusters        = @($shots | Group-Object Cluster | ForEach-Object {
      $g = $_.Group
      [pscustomobject]@{
        Cluster   = $_.Name
        Start     = $g[0].Timestamp.ToString('MM-dd HH:mm')
        End       = $g[-1].Timestamp.ToString('MM-dd HH:mm')
        Count     = $g.Count
        Machines  = (($g | Select-Object -ExpandProperty Machine -Unique) -join ',')
        Kinds     = (($g | Group-Object SourceKind | Sort-Object Count -Descending | ForEach-Object { "$($_.Name):$($_.Count)" }) -join ' ')
        CloudOnly = @($g | Where-Object CloudOnly).Count
      }
    })
  Items           = $shots
}

$json = $result | ConvertTo-Json -Depth 6
if ($OutFile) {
  $dir = Split-Path -Parent $OutFile
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding $false))
  Write-Host "WROTE: $OutFile  ($($shots.Count) items, $($result.Clusters.Count) clusters)"
}

if ($Format -eq 'json') { $json }
else {
  Write-Host ("ROOT: {0}   TOTAL: {1}   local {2} / cloud-only {3}" -f $root, $shots.Count, $result.LocalCount, $result.CloudOnlyCount)
  Write-Host ''
  $result.Clusters | Format-Table -AutoSize -Property Cluster, Start, End, Count, Machines, Kinds, CloudOnly | Out-String -Width 220 | Write-Host
}
