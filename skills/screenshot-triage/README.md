# screenshot-triage

截图目录清理技能。**逐张识图**判定哪些截图是“调试排错发给 AI”“汇报界面现状”这类用完即弃的，
把它们搬进 `<目录>\.deleted\<批次>\`，留下可还原清单。**从不真删**——批次内文件由你过目后自己清。

## 为什么需要它

截图目录的问题是“不敢删”而不是“删不掉”：一张调试截图可能含报错现场，也可能是随手一截的
窗口碎片。按文件名猜、按时间批量删，都会误伤。这个技能把判定做满，把风险压到最低：

- 认内容，不认名字：文件名只作分组提示，判定必须来自画面像素与文字
- 不删只搬：`.deleted` 是缓冲区，不是终点；`manifest.json` 记原相对路径，可原样还原
- 拿不准就不搬：`uncertain` 默认留在原地，等你单独看一眼

## 用法

```
用户：把我截图目录里能删的挑出来
     ↓
inventory.ps1        清点 + 按时间簇分组（只读元数据，不下载图片）
     ↓                用户圈定范围
子智能体 × N          每批 10~15 张逐张 read_image 判定 → 各自 out.json
     ↓
aggregate.ps1        合并 + 校验（路径/verdict/category/漏判）
     ↓
report.ps1           渲染 Markdown 清单（只把 A/B 算作「将搬移」）
     ↓
triage.ps1           默认 dry-run，把清单给你看
     ↓                你点头
triage.ps1 -Apply    搬进 .deleted\<批次>\，写 manifest + audit
```

### 命令

```powershell
$S = "$env:USERPROFILE\.dsh\skills\screenshot-triage\scripts"

# 1) 清点：看有哪些簇，圈定范围
pwsh -NoProfile -File "$S\inventory.ps1" -Path "C:\Users\autod\OneDrive\图片" -Format table

#    要逐条明细（给识图批次用）
pwsh -NoProfile -File "$S\inventory.ps1" -Path "<目录>" -Format json -OutFile "$env:TEMP\triage\inventory.json"

# 2) 演练（不动任何文件）
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Judgments "$env:TEMP\triage\judgments.json" -Batch 20261114-a

# 3) 真搬（用户点头后）
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Judgments "..." -Batch 20261114-a -Apply

# 4) 查看 / 还原
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Mode list
pwsh -NoProfile -File "$S\triage.ps1" -Path "<目录>" -Mode restore -Batch 20261114-a -Apply
```

### 输出约定

| 命令 | stdout |
|---|---|
| `inventory.ps1` | 簇表（`C001`…、起止时间、机器、来源类型、云端占位数） |
| `triage.ps1` dry-run | `PLAN: N 个文件，共 X MB` + 清单；末尾 `DRY_RUN: 什么都没动` |
| `triage.ps1 -Apply` | `MOVED: N` + `MANIFEST: <路径>` |
| 失败 | `FAILED: …` / `MISSING: n 个文件没找到` / `SKIP_BAD_VERDICT: …` / `SKIP_CATEGORY: …` / `SKIP_OUTSIDE_ROOT: …` |

**退出码**：`0` 成功或无需移动 · `1` 有文件缺失/搬移失败 · `2` 参数或输入不合法（目录不存在、判定文件不是合法 JSON 都算 2）。

## 判定口径

**清理范围只有 A、B 两类**，这是硬口径：脚本 `-AllowCategory` 默认 `@('A','B')`，
C/D/E 即使被判成 `trash` 也会被 `SKIP_CATEGORY` 拒绝。

| category | 含义 | 默认 |
|---|---|---|
| A | 调试排错时截下来给 AI 求助/自查的现场 | 可清（trash） |
| B | 给同事/上级汇报某界面现状的 | 可清（trash） |
| C | 需要留存（资料、凭证、硬数据表、结论长文） | **不清** |
| D | 私人/娱乐/与工作无关（视频截帧、闲聊） | **不清** |
| E | 无法判断（图标碎片、过小裁切） | **不清** |

为什么要卡这一刀：2026-11-14 第一次实跑时，把 bilibili 视频截帧判成 D 却照样搬走了——
因为当时“所有 trash 都搬”。**判断一张私人截图有没有价值不是本技能该干的事**，所以范围收窄到
A/B，其余一律不动。要放宽得显式加 `-AllowCategory C`（不建议）。

`verdict` 三档：`trash` / `keep` / `uncertain`。**误判 trash 的代价远大于多留一张**，
所以提示词里要求“拿不准就 uncertain”，脚本默认不搬 uncertain。

## 常用开关

| 参数 | 作用 |
|---|---|
| `-Apply` | 真执行（不带就是演练） |
| `-AllowCategory D` | 放宽 category 白名单（默认只 A/B）。`category` 缺失的条目**一律拒绝**，不做无类别放行 |
| `-IncludeUncertain` | 连 uncertain 一起搬（默认不搬） |
| `-Names a.png,b.png` | `-Mode restore` 时只还原指定几个文件；`-File` 调用下用逗号串，脚本会自己拆 |
| `-Force` | 还原时目标已存在则改名为 `.restored<时分秒>`，落在同一目录（不丢子目录） |

## 并发上限

派识图子智能体时同时最多 8 个（平台限制，超了报 `subagent limit reached`）。
14 批就分两拨派：先派 8 批，等前 8 批回来再派剩下的。

## OneDrive 注意

- **占位文件会下载**：属性含 `RECALL_ON_DATA_ACCESS` 的图，`read_image` 一读就触发下载
  （实测单张几秒，2KB 碎片也正常）。清点阶段不下载；先看 `CloudOnlyCount` 心里有数。
- **`.deleted` 会同步**：它在 OneDrive 目录里，搬进去 = 云端副本也被移走。这是预期行为。
- **没有跨盘情形**：`.deleted` 恒在被清目录之下，源与目标必然同盘，所以脚本不做跨盘检测。

## 测试

```powershell
pwsh -NoProfile -File "$S\tests\test-triage.ps1"
```

在临时目录自造样本跑全链路（清点/分组/演练/搬移/清单/还原/安全性），不碰任何真实图片。
