---
name: screenshot-triage
description: 清理截图目录：逐张识图判定哪些是“调试排错发给 AI”“汇报界面现状”这类用完即弃的截图，把它们精确搬进 <目录>\.deleted 并留可还原清单（不真删，人过目后自己清）。当用户说“清理截图”“截图太多了”“把调试截图删掉”“挑出能删的截图”“搬到 .deleted”“图片目录该整理了”时使用；用于 OneDrive/本地截图目录（Snipaste 命名）的批量归档，不用于相册照片整理。
---

# 截图清理（screenshot-triage）

一句话契约：**逐张识图判定 → 只搬 verdict=trash 的 → 搬进 `.deleted` 留清单 → 永不真删。**

判定原则：这套流程**必须逐张看图**。文件名里的窗口标题、时间簇只是分组的提示，
不是判定依据——截图会被改名、会被裁成碎片，只有像素和文字才是证据。

## 三条铁律

1. **不删。** 只用 `Move-Item` 搬进 `.deleted\<批次>\`，`manifest.json` 记录原相对路径，可原样还原。
   批次内文件由用户过目后**自己**手动清；任何情况下不调 `Remove-Item`、不动回收站。
2. **只搬 trash。** `keep` / `uncertain` 默认一律留在原地。真搬之前先跑 dry-run，把清单给用户过目。
3. **不改文件名、不改目录结构。** 除名字冲突加 `__1` 后缀外，不重命名、不折叠子目录。

## 脚本

| 脚本 | 作用 |
|---|---|
| `scripts/inventory.ps1` | 清点 + 按时间簇/机器/来源分组。**只读元数据，不打开图片**（不触发 OneDrive 下载） |
| `scripts/aggregate.ps1` | 合并多批识图 JSON → `judgments.json`，顺带校验路径/verdict/category/覆盖度 |
| `scripts/report.ps1` | 把 `judgments.json` 渲染成给人过目的 Markdown 清单（按日期分组；只把 A/B 算作「将搬移」） |
| `scripts/triage.ps1` | `-Mode move` 搬移（默认 dry-run）· `-Mode restore` 还原 · `-Mode list` 列批次 |
| `scripts/tests/test-triage.ps1` | 单元测试，自造样本跑全链路，不碰真实图片 |

脚本目录的简写（下文示例都用它）：

```powershell
$S = "$env:USERPROFILE\.dsh\skills\screenshot-triage\scripts"
```

## 流程

### 第一步：清点（不下载任何图）

```powershell
pwsh -NoProfile -File "$env:USERPROFILE\.dsh\skills\screenshot-triage\scripts\inventory.ps1" `
  -Path "C:\Users\autod\OneDrive\图片" -Format table
```

输出 203 张图分成的簇（`C001`…）、每簇的起止时间/机器/来源类型/云端占位数。
把这张表给用户，**让用户先圈定范围**（"清 11-01 到 11-04"、"只清 FZ-WORK 的"、"C001 到 C015"）。
不要替用户决定范围——范围是"目标"，属于必须问清的范畴。

要拿逐条明细供识图用，加 `-OutFile`：

```powershell
... -Format json -OutFile "$env:TEMP\triage\inventory.json"
```

### 第二步：逐张识图（派子智能体）

**判定范围只有两类：A 调试求助、B 汇报界面。C/D/E 一律不清**——这是硬口径（`triage.ps1` 默认只放行 A/B）。
用户要清的是“用完即弃的调试/汇报截图”，不是替他判断私人内容有没有价值。
2026-11-14 踩过的坑：把 bilibili 视频截帧判成 D 却照样搬走，因为当时“所有 trash 都搬”。别重犯。

把清单先写成 txt（一行一个绝对路径），切批 **每批 10~15 张**。子智能体并发有上限
（本机实测同时 8 个，超了会 `subagent limit reached`）：先派 8 批，剩下的等空位再派。

每批的 prompt 必须自包含（子智能体看不到主对话），照下面这份改：

```text
你要逐张判断一批截图是否"用完即弃"。用 read_image 打开每一张，如实描述你看到的像素内容，然后判定。

铁律：
- 文件名只是元数据提示，不是证据。文件名写"微信"不代表画面是微信；名字可能被改过。
- 看不到就如实说 readable=false，不要编造文字。极小截图（几百字节）可能是界面碎片，按实际内容判。
- 云端占位文件（OneDrive）首次读取会自动下载，超过 120 秒请报告超时并跳过，不要重试超过两次。

0. 先读 <清单文件绝对路径>（UTF-8，每行一个绝对路径，共 N 张）。清单就是判定范围，不要多也不要少。
1. 对清单里每一张用 read_image 打开，如实说出看到的像素内容。文件名只是元数据提示，不是证据。

每张图回答：
1) window_type：什么类型界面（终端/IDE/浏览器/聊天/播放器/办公文档/无法判定）
2) evidence：抄两三段你真正看到的文字；无文字就说"无可抄文字"
3) category：
   A = 调试排错时截下来给 AI 求助/自查的现场（报错弹窗、异常堆栈、日志、配置不对、界面 bug）
   B = 给同事/上级汇报某界面现状的截图
   C = 需要留存：资料、凭证、硬数据表、结论长文、报错存档
   D = 私人/娱乐/与工作无关：视频截帧、人物照片、闲聊、追剧
   E = 无法判断：图标碎片、过小裁切、看不出上下文
4) verdict：
   trash     = category 是 A 或 B，且确实用完即弃
   keep      = category 是 C/D/E
   uncertain = 看得出像 A/B，但拿不准是否还需要留
5) reason：一句话，指到具体证据（“cmd 里 llama-server 的 throughput 日志，无报错”）
6) confidence：high/medium/low

只有 A/B 会被清。**私人/娱乐内容（人物、视频画面、闲聊）一律 D，绝不 trash。**
宁可 uncertain 不要误 trash：漏清只是多留一张，误清可能丢东西。

把最终 JSON 写到 <输出文件绝对路径>（UTF-8、无 BOM）。条目数必须等于清单张数。
回复只写一行统计：张数 / trash / keep / uncertain，外加异常（读不到、超时）。不要把 JSON 贴进回复。
```

**要点**：

- **让子智能体把 JSON 写进文件，不要在回复里贴。** 实测有子智能体正文写满判定、JSON 漏发，整批白跑。
- 每批都必须有 `out.json`，且条目数 == 清单张数。缺了用 `aggregate.ps1 -RequireAll` 抓出来，**重派那一批**，不要手工拼。
- `path` 原样返回，汇总按路径对齐，不要按文件名匹配。
- 实测一个子智能体一批 15 张没问题；超过 20 张建议再切。

各批结果先各自存成文件，再用 `aggregate.ps1` 合并（它会校验路径是否越界、verdict 是否合法、
可选 `-RequireAll` 检查是否每张都有判定）：

```powershell
pwsh -NoProfile -Command "& '$S\aggregate.ps1' -Path '<目录>' `
  -Inputs '<批次1.json>','<批次2.json>','<批次3.json>' -OutFile `"$env:TEMP\triage\judgments.json`""
```

> ⚠️ `-Inputs` 是数组参数，**必须用 `pwsh -NoProfile -Command "& ..."` 内联调用**并按逗号分隔传入。
> 用 `pwsh -File script.ps1 -Inputs "a","b"` 会把整串当成一个字符串，`-File` 不做数组绑定。
>
> ⚠️ 这些脚本用 `Write-Host` 输出结论，走的是**信息流**。在 PowerShell 里捕获它们要用 `6>&1`：
> `$out = & aggregate.ps1 ... 6>&1`。只写 `2>&1` 会抓到空值——别据此以为脚本没跑。

### 第三步：汇总 → 给用户过目 → 搬

用 `aggregate.ps1` 合并成 `judgments.json`，再用 `report.ps1` 渲染一份清单给用户看（比贴一堆文件名好读）：

```powershell
# 合并（校验路径/verdict/category，-RequireAll 顺带查漏判）
pwsh -NoProfile -Command "& '$S\aggregate.ps1' -Path '<目录>' -Inputs '<b1.json>','<b2.json>' -OutFile `"$env:TEMP\triage\judgments.json`" -RequireAll"

# 出清单（只把 A/B 算作「将搬移」，C/D/E 单独列、承诺不搬）
pwsh -NoProfile -File "$S\report.ps1" -Path "<目录>" -Judgments "$env:TEMP\triage\judgments.json" -OutFile "$env:TEMP\triage\清单.md" -Borderline
```

然后：

```powershell
# 先演练，把数字与清单给用户看
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Judgments "$env:TEMP\triage\judgments.json" -Batch 20261115-a

# 用户明确点头后才真搬
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Judgments "..." -Batch 20261115-a -Apply
```

**报告给用户的内容**（别只报数字）：将搬移多少张、high/medium/low 各几张、按 category 分布、
`uncertain` 有几张建议他单独看一眼、`.deleted` 落在哪个批次目录、怎么还原。

还原（`-Names` 只还原指定几张；`-File` 调用时用逗号串，脚本会自己拆）：

```powershell
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Mode restore -Batch 20261115-a            # 先看清单
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Mode restore -Batch 20261115-a -Apply
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Mode restore -Batch 20261115-a -Names "a.png,b.png" -Apply
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Mode list                                  # 看所有批次
```

## OneDrive 的两个坑

- **占位文件会下载。** 属性含 `RECALL_ON_DATA_ACCESS` 的图片，`read_image` 一读就触发下载（实测单张几秒，2KB 的也正常）。
  清点阶段不下载；识图阶段按需下载，这是必须付的代价。**先跑 `inventory.ps1` 的 `CloudOnlyCount` 告知用户会下载多少张。**
- **`.deleted` 会同步。** 它在 OneDrive 目录里，搬进去 = 云端副本也被移走。要本地隔离得配 OneDrive 排除项，通常不可行，别承诺。因此也不存在跨盘搬移：`.deleted` 恒在被清目录之下。

## 边界

- 不判断"内容好不好看"、不自动删；只做机械分类 + 搬运。
- 不碰 `.deleted` 里已有的东西（`inventory.ps1` 默认跳过它）。
- 单次超过 ~300 张就按簇分批做，别一口气派 30 个子智能体。
- 用户没圈定范围、没点头搬移之前，停在"清单"这一步。
