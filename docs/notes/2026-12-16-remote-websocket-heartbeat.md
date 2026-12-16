# 远程访问频繁重连：DSH WebSocket心跳从2秒调到30秒（2026-12-16）

## 症状

安卓WebView客户端经`https://dsh-work.fshake.com/`访问本机DSH（VPS nginx → weft mode2隧道 → 127.0.0.1:8791）时很卡，每分钟多次“重新连接中”。

## 证据

- `C:\nssm\weft\weft.log`在20:01–20:03反复出现约160KB、406KB、1.4–2.9MB的下行流，多数只活1–14秒。例：20:03:10同时结束2,059,303字节和406,066字节两条流，20:03:24又是2,059,959和406,067字节，20:02:35是2,015,173和406,148字节。
- 同期weft隧道会话本身没断：20:00:52 `upgrade_to_ws`，20:05:52才因空闲回收。断的是DSH的`/api/remote.mux` WebSocket。
- 源码：`@deepseek-ai/dsh-api-gateway`的`src/index.ts`默认`websocketHeartbeatIntervalMs: 2000`；`src/stream-server.ts`的`MAX_MISSED_HEARTBEATS = 2`，心跳定时器每个间隔检查一次，约4–6秒无活动（Pong、收到帧、写未立即完成都算活动）就`socket.terminate()`。慢链路下Pong排在下行大包后面，会被误判断线。
- 每次重连后客户端会重新拉约160KB、406KB、1–3MB的列表和会话状态；大包进一步占住链路、延迟Pong，形成“断线→重拉大包→再断”的循环。weft不记录HTTP URL，具体接口未抓包坐实，这是按时序与响应大小的推断。

## 已做的修改

在`C:\Users\autod\.dsh\profiles\aa\cordis.patch.yml`追加：

```yaml
- id: typert-gateway
  name: "@deepseek-ai/dsh-api-gateway"
  config:
    websocketHeartbeatIntervalMs: 30000
```

YAML校验通过，`typert-gateway`条目为active。aa profile启用了`include:hmr`，DSH 0.3会监视profile补丁：20:16:51写入，约20:16:55完成重组并重载该插件，正在进行的那一轮回复被释放（会话记录`turn/end`的reason为`aborted`/`disposed`），界面因此短暂显示“已停止”。这是HMR重载，不是DSH进程或远程服务停止：DSH PID 11232未变，8791端口持续监听，没有手动重启。

## 结果

改后用户反馈明显流畅。本例断的是DSH的WebSocket，不是安卓WebView壳，也不是weft会话轮换。若以后再次出现，先看weft日志里的流是否又在1–14秒内反复结束、并重复下发1–3MB的大包。

## 复用提示

- DSH 0.3的`dsh-api-gateway`默认2秒心跳、连续漏2次即断；对经隧道/移动网络且首屏要拉数MB状态的场景过紧。调到30秒后判定窗口约一分钟以上，代价是真正的僵死连接被发现得更慢。
- 开着HMR时改profile配置会自动重载，并可能中断正在进行的回复，不要在大回合进行中改。本次不需手动重启；HMR关闭或需要绝对确定时再重启DSH。
- 证据边界：没抓手机端的WebSocket Close code。心跳误杀是“DSH默认值 + weft时序 + 改后体感”的强推断，不能排除其他网络因素对改善也有部分贡献。
- 相关旧排查（项目文档，2026-12-16前）：2026-11-22《weft反向隧道（mode2）会话重建导致公网访问卡顿》；2026-12-14《DSH心跳归因排查》（当时尚未证实心跳是原因，本文更正其“修改需重启”的说法）；2026-12-15《dsh-remote-android重连与流式一次性输出》。
- 附注：本次启动日志仍显示`@agents-anywhere/dsh-bridge-next@2.1.0`因`@deepseek-ai/dsh-typert-protocol`要求`<0.3.0-0`被跳过；那是另一条远程插件链路，不是本次反复断线的原因。
