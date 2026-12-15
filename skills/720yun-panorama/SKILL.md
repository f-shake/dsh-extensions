---
name: 720yun-panorama
description: 从720yun（720云）作品下载全景原图：解析页面内嵌XML，取最高级立方体瓦片，拼成六面后用本机krpano转成2:1等距柱状图（用户说的“1:2原图”）。当用户发来www.720yun.com/t/...链接，要求“下载720原图”“导出全景图”“要高清离线全景”时使用。
---

# 720yun全景图下载（720yun-panorama）

一句话契约：**给一个720yun作品链接，输出一张2:1等距柱状JPEG；不用登录，不碰作者工作台。**

## 适用边界

- 用于`https://www.720yun.com/t/<pid>?scene_id=<id>`这类标准全景作品；链接能打开、查看器里是CUBE全景，就能取公开瓦片。
- 只支持页面的CUBE多分辨率结构。3D模型、视频、大像素（平台不保存原图）或加密作品不支持，报错即停。
- 平台不公开作者上传的原件。脚本拼的是**公开页面的最高分辨率**；作者本人要真正的原件，要去工作台“下载原图”。
- 图中没有查看器热点标注（“北”“路名”“地块名”等只是页面热点，不在瓦片里）。
- 用户说“1:2原图”通常指2:1等距柱状全景（宽=2×高）；脚本固定输出2:1，不会反过来。

## 用法

脚本：`scripts/720yun_panorama.py`。用装好Pillow的Python运行；本机直接用系统Python：
`C:\Users\autod\AppData\Local\Programs\Python\Python310\python.exe`（`.venv-diary`没有Pillow，不要用）。

```powershell
$py = 'C:\Users\autod\AppData\Local\Programs\Python\Python310\python.exe'
$script = "$env:USERPROFILE\.dsh\skills\720yun-panorama\scripts\720yun_panorama.py"

& $py $script "https://www.720yun.com/t/<pid>?scene_id=<id>" `
  -o "C:\Running\hermes\_artifacts\<日期>_720yun\<标题>_全景原图_2x1.jpg"
```

- 默认宽度=4×最高级立方体面边长（面4608→18432×9216；面5760→23040×11520），JPEG质量95、4:4:4。要小体积就加`--width 8192`或`--quality 90`。
- 多场景作品：链接带`scene_id`；不写时取第一个并打印提示。`--list`列出全部场景（scene_id、标题、面边长、pano_id）。
- `--dry-run`只解析并打印最高级、分片数、样片URL，不下载。
- `--work`指定缓存目录（默认`%TEMP%\720yun_panorama\<pid>_<scene_id>`），里面是`tiles\`与`faces\`；重跑会复用缓存。
- `--krpano`指定`krpanotools.exe`；默认自动找`C:\Running\panos\krpano-*\krpanotools.exe`（取版本最高的），也认`KRPANOTOOLS`环境变量。
- `--force`覆盖已存在的输出文件；`--no-cache`强制重下全部瓦片；`--min-interval`默认0.1秒；`--workers`默认4。

## 脚本做了什么

1. 取作品页面HTML，解析`window.__INITIAL_STATE__`里的`'xml'`字符串。多场景作品的XML里包含全部`<scene>`，不是只含当前场景。
2. 按URL里的`scene_id`选场景（没有就取第一个）。标题取自`<config><panos><pano><info title="...">`。
3. 在根元素里找最高级的CUBE多分辨率级别：比较`tiledimagewidth`，不写死`l3`或`l4`。分片数=`ceil(面边长 / tilesize)`。
4. 解析XML图片变量：`%$cdnDomain142%`→`https://ssl-panoimg142.720static.com`。规则来自720yun前端：`ssl-panoimg{0..150}.720static.com`。
5. 替换瓦片模板里的`%s`（面）、`%v`、`%h`。分片索引从`baseindex`（默认1）开始；`%0v`表示补零到2位，`%00v`补到3位（实现为`1 + 0的个数`）。
6. 下载六面`f,b,l,r,u,d`的N×N片，拼成六张正方形PNG。
7. 调`krpanotools cubetosphere`：`-f/-b/-l/-r/-u/-d`指定六面，`-size=WxH`指定输出，写出2:1 JPEG。

## 反爬与限速

实测（2026-12-15）：

- **不需要登录**，作品页的`window.__INITIAL_STATE__`里就有完整XML；不要去找隐藏接口或带cookie。
- **EdgeOne会看客户端HTTP栈**：同一个瓦片URL、同样的UA和Referer，Python urllib会收到约1KB的HTML挑战页（实测984~989字节，HTTP 200，内容是`<script>...`），系统curl.exe和PowerShell的HttpClient能拿到真图。脚本默认用curl.exe，没有curl才回退urllib。
- **图床有防盗链**：请求要带浏览器UA和`Referer: https://www.720yun.com/t/<pid>`；缺少Referer时静态资源同样会被拦。
- **不要扫目录/猜文件名**：连续高频HEAD探测会触发EdgeOne，返回HTTP 567的HTML挑战页（不是图片）。脚本只用GET，下载前就知道完整URL。
- 脚本的节奏：4线程、全局最小间隔0.1秒（约10片/秒）、失败退避重试；连续8次限流/挑战/异常就熔断并退出。缓存命中直接跳过。
- 只接受真实图片（JPEG/PNG/WebP魔数）；HTML挑战页按失败重试。
- **不解挑战JS、不伪造cookie/token、不换IP、不使用代理池**。持续被拦就停下，稍后再试；别加大并发或缩短间隔。
- 实测：4608面作品用PowerShell/.NET下载486片，约50秒、0失败；2048面作品用curl.exe下载96片，9.8秒、0失败，输出8192×4096。

## 验证与交付

- 脚本写完会检查输出尺寸与2:1比例。已知：面4608作品输出18432×9216，JPEG质量95，约45MB。
- 交付前确认文件存在、尺寸正确；远程交付用投递条，不要把大图路径直接贴成正文。
- 文件名约定：`<标题>_全景原图_2x1.jpg`。
- 中间瓦片和六面PNG在`--work`缓存里；需要清理时先看清单再动手。

## 已知坑

- **级别不一定是l3**：多场景作品可能是l4（面5760）、l2、l1混用；从XML里按`tiledimagewidth`取最高。
- **分片索引是1-based**：`baseindex`默认1；XML可能写`%0v`补零，别把它当0-based。
- **尾片可能不完整**：面2816、面1536这类级别，最后一行/列可能是256或128像素，不是每片都512；拼接按实际尺寸校验。
- **CDN编号随作品变**：不要写死142/133。
- **Python urllib在图床上会被EdgeOne挡回挑战页**：这不是Referer没带对，也不是瓦片不存在；用curl.exe或PowerShell。
- `preview.jpg`不是等距柱状图，而是1×6的立方体条（实测256×1536），不要拿它当全景输出。
- 多场景作品的默认场景不一定是链接里的那个：链接尽量带`scene_id`，或用`--list`查。
- 输出可能很大：面5760时默认23040×11520；需要小图就`--width`。
- 这台机器的krpano在`C:\Running\panos\krpano-1.23.1\krpanotools.exe`；换机器时用`--krpano`或`KRPANOTOOLS`。
