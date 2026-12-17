---
name: docsearch-update
description: 更新/重建 D:\工作内容 文件检索索引（docsearch）。用户说「更新一下索引」「我刚存了新文件搜不到」「重建索引」「索引什么时候更新/改成每天几点更新」「检查索引状态」时使用；也在 docsearch-search 提示快照过旧时主动调用。判断依据是**要动的是索引本身**（增删改记录、调整定时任务），不是查文件内容。
---

# 索引更新与维护（docsearch-update）

索引引擎：`D:\工作内容\.docsearch\docsearch.py`（SQLite FTS5 + jieba，OLE 老格式经 Office/WPS COM 转换）。
配套检索技能：docsearch-search。

## 状态检查（每次动手前先跑）

```powershell
& "C:\Users\autod\anaconda3\python.exe" "D:\工作内容\.docsearch\docsearch.py" --json stats
```

- `ok:false, error:索引库不存在` → 需要全量 `build`（首次 20–60 分钟，COM 转换占大头）。
- `ok:true` → 看 `by_status`：`skipped`/`error` 多说明上轮 Office 被占用或文件损坏，`update` 会自动重试它们。
- 另可跑 `--json com-check` 看当前哪些 Office/WPS 进程在运行（运行中对应的批次本轮会跳过，属正常保护行为）。

## 更新

```powershell
& "C:\Users\autod\anaconda3\python.exe" "D:\工作内容\.docsearch\docsearch.py" --json update
```

- **增量**：只处理新增/变更（mtime+size）/失败重试/已删除清理。日常 1–10 分钟。
- 文件多时放后台跑：pwsh 用 `run_in_background`，跑完用 `job_output` 收结果；过程日志随时看 `D:\工作内容\.docsearch\build.log`。
- 并发保护：有索引任务在跑时再触发会直接返回「已有索引任务在运行」，**不要**杀进程，等它跑完。

```powershell
& "C:\Users\autod\anaconda3\python.exe" "D:\工作内容\.docsearch\docsearch.py" --json build
```

- **全量重建**：所有支持类型重新抽取。只在 stats 显示大面积异常、或用户明确要重建时用。

## 结果解读（JSON）

- `removed`：清理的已删除文件数；`added`/`updated`/`retried`：本轮新增/变更/失败重试的文件数（build 模式下 added=全部，updated/retried=0）；`filename_only`：无正文类型（图片/zip 等，按名可搜）。
- `by_status`：`ok` 有正文 / `scanned_pdf` 扫描件（标记了但无 OCR，正文为空）/ `skipped` 本轮 Office 被占用 / `error` 抽取或转换失败（下一轮自动重试）。
- `ole`：各老格式转换明细（converted/errors/skipped）。
- 向用户汇报时给：总数、状态分布、失败数与典型原因、耗时。`skipped` 不必报警，说明「用户当时在用 Office，下轮自动补」即可。

## 定时任务（每日自动更新）

计划任务名 `DocSearchDailyUpdate`，默认每天 00:30（时刻记在 `D:\工作内容\.docsearch\config.json` 的 `update_time`，AI 可按用户要求改）。

查询：

```powershell
schtasks /Query /TN "DocSearchDailyUpdate" /FO LIST
```

任务入口是 PowerShell 包装（本机 GBK 码页下 **bat 文件里的中文路径会被 cmd 解析坏，勿改回 bat**；**勿用 PS `*>`/`*>>` 重定向**——`*>` 是覆盖且 PS 5.1 会按 OEM 码页解码原生 stdout 产生乱码。JSON 由引擎在 `DSEARCH_SCHEDULED=1` 时自己以 UTF-8 追加写 `scheduled.log`）。

注册或改时刻（先读 config.json 的 `update_time`；用户要求改时间时**先改 config.json 再重建任务**，保持两处一致；不要用 schtasks /TR 传中文路径，会被引号转义弄坏）：

```powershell
$arg = '-NoProfile -Command "$env:DSEARCH_SCHEDULED = ''1''; & ''C:\Users\autod\anaconda3\python.exe'' ''D:\工作内容\.docsearch\docsearch.py'' --json update"'
Unregister-ScheduledTask -TaskName "DocSearchDailyUpdate" -Confirm:$false
$action = New-ScheduledTaskAction -Execute "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -Daily -At "00:30"
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 3)
$principal = New-ScheduledTaskPrincipal -UserId "autod" -LogonType Interactive
Register-ScheduledTask -TaskName "DocSearchDailyUpdate" -Action $action -Trigger $trigger -Settings $settings -Principal $principal
```

- 任务日志：`D:\工作内容\.docsearch\scheduled.log`（UTF-8 JSON 行，每次运行追加一行）+ `build.log`（人读过程日志）。用户问「昨晚更新了吗」，看这两处的最新时间戳。
- 验证手工触发（用户要求或刚改完时刻时）：`schtasks /Run /TN "DocSearchDailyUpdate"`，稍后 `--json stats` 确认有活动，或直接看 build.log。

## 边界

- 不改数据库结构、不删库（重建用 `build`，它内部是清档重抽）。
- Office/WPS 被占用时对应批次自动跳过，**不要**为此去杀用户的 Office 进程。
- 手动跑 `update` 前提醒用户：索引运行期间**别打开/操作 Office**——批次结束引擎按快照差集清理「新增」Office 进程（防孤儿卡死预检），运行中途新开的同型进程可能被一并清掉（夜间 00:30 自动更新不受影响）。
- 引擎代码变更属于开发工作，走 vibe-coding 流程，不在本技能内随手改 `docsearch.py`。
