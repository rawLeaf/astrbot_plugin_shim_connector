# 技术支持：astrbot_plugin_shim_connector

> 面向排查。用户报问题 → 按本文从上往下走。
>
> 插件仓库：https://github.com/rawLeaf/astrbot_plugin_shim_connector
>
> **适用版本**：v1.7.11（2026-11-21），并包含 11-21～11-22 已部署但尚未发版的 shim 改动。
> **最后更新**：2026-11-23

---

## 0. 30 秒判断卡在哪一层

AstrBot 调模型的链路是：

```
AstrBot → provider(<source_id>/<model>) → http://127.0.0.1:<port>/v1 → shim → 上游客户端协议
```

四层任意一层断都会表现为「机器人不说话」。按下面顺序判定：

| 检查 | 命令 | 正常表现 |
|---|---|---|
| ① 插件装了吗 | AstrBot 插件页看有没有本插件 | 已启用 |
| ② shim 起了吗 | `/shim` | 对应行显示 `[运行]` |
| ③ provider 注册了吗 | 面板「服务提供商」搜 `shim_` | 有对应条目 |
| ④ shim 能回话吗 | `curl` 直接打 shim | 返回 JSON 内容 |

**哪一层先断，就修哪一层。** 不要跳着查。

> 想快速看全貌：插件页面「扩展功能 → 本机模型接入」顶部有「检测 Node」「启动全部」按钮；也可以调 Web API `status`（见第 12 节）。

---

## 1. 第一层：插件没装好

### 症状

- 插件页看不到「本机模型接入」
- 或者装了但一直是红色/报错

### 排查

| 检查项 | 怎么看 |
|---|---|
| 目录结构对不对 | `<AstrBot>/data/plugins/astrbot_plugin_shim_connector/` 下应有 `main.py` `metadata.yaml` `shims/` |
| `shims/` 在不在 | 缺了就是拷贝不全，插件起不来 shim |
| AstrBot 版本 | 需要 `>=4.11.0` |
| 日志报什么 | 面板「日志」页搜 `shim_connector` |

### 常见报错

| 报错 | 原因 | 解决 |
|---|---|---|
| `ModuleNotFoundError: astrbot.api` | 装错位置（装到了非插件目录） | 重新从插件页安装 |
| `ImportError: cannot import name filter` | AstrBot 版本太旧 | 升级 AstrBot |
| 插件列表里显示但加载失败 | `metadata.yaml` 的 `name` 与目录名不符 | 目录名必须是 `astrbot_plugin_shim_connector` |

---

## 1.5 【常见事故】备份目录建在 plugins/ 里 → 插件加载失败

### 症状

插件页出现一个诡异的失败项，名字带 `.bak-` 之类的时间戳后缀：

```
加载失败插件（1）
astrbot_plugin_shim_connector.bak-2026-10-31T0758
No module named 'data.plugins.astrbot_plugin_shim_connector.bak-2026-10-31T0758'
```

日志反复出现：

```
Loading plugin astrbot_plugin_shim_connector.bak-2026-10-31T0758 ...
could not recover from instantiation
Failed to import plugin ...: No module named ...
```

### 根因

**AstrBot 会扫描 `data/plugins/` 下的每一个子目录当作插件。**
如果你把备份目录建在 plugins/ 里面，它就会被当成一个残缺插件反复加载。

```
data/plugins/
├── astrbot_plugin_shim_connector/                 ← 正式插件
└── astrbot_plugin_shim_connector.bak-20261031/    ← ❌ 备份，被当成插件扫了
```

备份目录里通常没有正确的 `main.py` / `metadata.yaml`（或路径结构已变），
所以必然 `ModuleNotFoundError`。

### 处理

**第 1 步：删除 plugins/ 里的备份目录**

```powershell
# 先确认目标（务必看输出）
Get-ChildItem 'D:\<AstrBot>\data\plugins' -Directory |
    Where-Object { $_.Name -match '\.bak-|\.old|副本' } |
    Select-Object FullName, @{n='MB';e={[math]::Round((Get-ChildItem $_.FullName -Recurse -Force -File -EA SilentlyContinue | Measure-Object Length -Sum).Sum/1MB,2)}}
```

确认后**移到 plugins 外面**（不要直接删，留个后路）：

```powershell
$trash = "D:\_trash_" + (Get-Date -Format yyyyMMdd_HHmmss)
New-Item -ItemType Directory $trash -Force | Out-Null
Get-ChildItem 'D:\<AstrBot>\data\plugins' -Directory |
    Where-Object { $_.Name -match '\.bak-' } |
    ForEach-Object { Move-Item $_.FullName (Join-Path $trash $_.Name) -Force }
```

**第 2 步：重启 AstrBot**

失败记录缓存在内存里的星标管理器，**光删目录不够**，必须重启才会从面板消失。

```powershell
D:\<AstrBot>\停止-AstrBot.bat
D:\<AstrBot>\启动-AstrBot.bat
```

**第 3 步：验证**

重启后到插件页看「加载失败插件」应该为空，日志搜 `.bak-` 不再有新记录。

### 正确做法

**备份必须放在 AstrBot 扫描范围之外。**

| | 路径 |
|---|---|
| ❌ 错 | `D:\<AstrBot>\data\plugins\<插件名>.bak-<时间戳>\` |
| ✅ 对 | `D:\<备份盘>\backups\<插件名>-<时间戳>\` |

推荐的备份命令：

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$src   = 'D:\<AstrBot>\data\plugins\astrbot_plugin_shim_connector'
$dst   = "D:\<备份盘>\backups\astrbot_plugin_shim_connector-$stamp"

New-Item -ItemType Directory (Split-Path $dst) -Force | Out-Null
Copy-Item $src $dst -Recurse -Force
Write-Output "备份完成: $dst"
```

---

## 2. 第二层：shim 没起来

### 症状

`/shim` 显示 `[停止]`，或日志里有 `找不到 node`。

### 排查顺序

**2.1 先看 Node.js 在不在**

插件日志搜 `找不到 node`。如果没有，用配置里的 `advanced.node_path` 手动指定。

插件查找顺序：

1. 配置里的 `advanced.node_path`（最优先）
2. `PATH` 里的 `node`
3. 标准安装位置：
   - `%ProgramFiles%\nodejs\node.exe`
   - `%ProgramFiles(x86)%\nodejs\node.exe`
   - `%LOCALAPPDATA%\Programs\nodejs\node.exe`
   - `%NVM_HOME%\node.exe`

**装在别的盘 / 绿色版？** 直接把完整路径填到 `advanced.node_path`。

自检：

```powershell
where.exe node
node --version
```

**2.2 看 shim 日志（v1.1.0 起直接能看）**

> v1.1.0 之前插件用 `DEVNULL` 把 shim 输出丢了，必须手动跑。
> **现在已改成写文件，直接在聊天里发命令就行。**

```
/shim logs workbuddy          # 该 shim 最后 20 行
/shim logs trae 50            # 最后 50 行（上限 200）
/shim logs                    # 所有 shim 各 20 行
```

文件位置：

```
<AstrBot>/data/plugin_data/astrbot_plugin_shim_connector/
├── workbuddy.log
├── trae.log
├── qoder.log
├── workbuddy_intl.log
├── vision.log
└── llm_pool.log
```

每次启动会写一行分隔头，超 2MB 滚动成 `.log.1`：

```
===== 2026-10-29 11:48:44 启动 workbuddy (:8787) =====
[workbuddy-shim] listening on http://127.0.0.1:8787/v1  (region=cn)
```

**shim 秒退时插件会自动把日志尾部打进 AstrBot 日志**，所以先看 AstrBot 日志通常就够：

```
[shim_connector] trae 启动后立即退出 (code=2)
<日志最后 15 行>
```

**兜底：手动跑**（插件没起来、或要看实时输出时）

```powershell
cd <AstrBot>/data/plugins/astrbot_plugin_shim_connector/shims
$env:WB_SHIM_PORT="8787"; $env:WB_SHIM_TOKEN="sk-workbuddy-local"
node workbuddy-shim.mjs
```

（把 `WB_SHIM` 换成 `TRAE_SHIM` / `QODER_SHIM` / `VISION_SHIM` / `LLM_POOL` 测对应的）

**2.3 按报错对号入座**

| shim 报错 | 原因 | 解决 |
|---|---|---|
| `no desktop auth file found` | 客户端没装或没登录 | 装客户端并登录 |
| `sign-in is encrypted but the at-rest key is unavailable` | 找不到 WorkBuddy 桌面端 | 装 WorkBuddy，或设 `WORKBUDDY_APP_EXECUTABLE` |
| `Cannot find module` | `shims/` 下文件缺失 | 重新安装插件 |
| `EADDRINUSE` | 端口被别的程序占了 | 改配置端口，或杀掉占用进程 |
| 启动后立刻退出 | 凭据读取失败，见上面两条 | |

**2.4 端口被谁占了**

```powershell
netstat -ano | findstr :8788
```

拿到 PID 后：

```powershell
tasklist /FI "PID eq <PID>"
```

**2.5 shim 反复重启 / 日志里刷屏「已启动」**

v1.7.0 引入看门狗（约 30 秒巡检一次，发现没在跑的 shim 就拉起）。早期版本会误判，导致每 30 秒把所有 shim 重建一遍。

| 版本 | 修了什么 |
|---|---|
| 1.7.1 | 判据改成「进程句柄 → 状态文件里的 PID → 端口」三重，端口探测超时 0.5s → 3s（Windows 本机握手要 0.6～1.0s） |
| 1.7.4 | 新增 90 秒启动宽限期（`WATCHDOG_SPAWN_GRACE_SEC`），vision / llm_pool 启动慢也不会被重复拉起 |

- 现在还刷屏，说明跑的是旧版，先看 `metadata.yaml` 的 `version`。
- vision / llm_pool 启动时要拉名册、探测上游，**十几秒后才监听端口**。页面短暂显示「未在运行」是正常的，等 20 秒左右。

**2.6 stop 了但进程还在 / 端口还被占**

- 实测出现过 `stop` 报成功、进程却还活着的情况。用 2.4 找到 PID 后强杀，确认端口释放再 start：

```powershell
taskkill /PID <PID> /T /F
```

- 插件重载后，正在运行的 shim 走「复用」分支，插件手里没有进程句柄，`stop` 会报「不是由插件启动的」。这是既有行为：先物理杀掉，再让插件 `start`，之后 `stop` 才正常。

**2.7 shim 退出日志怎么读**

| 日志 | 含义 |
|---|---|
| `[INFO] xxx 已停止 (code=N)` | 主动停止（enable=false / 手动 stop / 换端口 / 重载），正常（11-22 起才分级，之前一律报 ERRO） |
| `[INFO] xxx 已退出 (code=0)` | 自己正常结束，比如父进程退出后跟随退出 |
| `[ERRO] xxx 意外退出 (code=N)` + 日志尾部 | 崩溃或被外部杀掉，要查 |
| shim 日志里 `父进程 xxx 已退出，shim 随之退出` | AstrBot 关了，shim 10 秒内跟着退（v1.7.3 起），不留孤儿进程 |
| 退出码 `3` | 端口被占（`EADDRINUSE`） |
| 退出码 `4` | 其他监听错误（`EACCES` / `EADDRNOTAVAIL`） |
| 退出码 `4294967295` | 进程被强杀（`0xFFFFFFFF`） |

---

## 3. 第三层：provider 没注册

### 症状

shim 在跑（`/shim` 显示 `[运行]`），但 AstrBot 模型列表里没有 `<source_id>/` 开头的条目。

### 原因与处理

| 原因 | 判定 | 解决 |
|---|---|---|
| `/v1/models` 返回空 | 手动 curl 看 | 见 3.1 |
| `auto_register` 被关 | 看配置 | 打开并重启 |
| provider 已存在同名 | 面板搜 `shim_` | 正常，不用管 |
| 注册时抛异常 | 日志搜 `注册 shim_` | 看具体错误 |

> - v1.7.10 起，插件加载 15 秒后会自动补偿一次，把「配置启用但没在跑」的 shim 拉起并注册 provider，之后由看门狗兜底。**刚装完插件先等一会儿再查。**
> - provider id 格式是 `<source_id>/<model>`，例如 `trae_shim/DeepSeek-V4-Flash-Official`。面板里搜 `_shim/` 比搜 `shim_` 准（`shim_` 是 v1.0.0 的旧格式）。

### 3.1 手动确认 shim 返回了什么

```powershell
# WorkBuddy
curl -H "Authorization: Bearer sk-workbuddy-local" http://127.0.0.1:8787/v1/models

# Trae
curl -H "Authorization: Bearer sk-trae-local" http://127.0.0.1:8788/v1/models

# Qoder
curl -H "Authorization: Bearer sk-qoder-local" http://127.0.0.1:8789/v1/models
```

正常应该返回 `{"object":"list","data":[{"id":"..."}]}`。

如果 `data` 是空数组 `[]`，插件就不会注册任何 provider —— 这就是根因。

**注意 Qoder 较慢**（要实时拉上游模型目录，可能要 10 秒以上），curl 加 `--max-time 30`。

### 3.2 手动加总比等插件快

实在搞不定自动注册，就在面板手动加一个 provider_source：

| 字段 | 值 |
|---|---|
| 类型 | `openai_chat_completion` |
| api_base | `http://127.0.0.1:8788/v1` |
| key | `sk-trae-local` |

然后引用模型，`model` 填 `/v1/models` 返回的 id。

**别忘了 `modalities` 要带 `tool_use`**，否则工具会被静默剥掉。

---

## 4. 第四层：能连但模型不回话

### 症状

provider 有了，发消息机器人不回复 / 回复空 / 超时。

### 4.1 先直接打 shim，绕开 AstrBot

```powershell
$body = '{"model":"DeepSeek-V4-Flash-Official","messages":[{"role":"user","content":"说三个字"}],"stream":false}'
Invoke-RestMethod -Uri "http://127.0.0.1:8788/v1/chat/completions" -Method Post `
  -Headers @{"Authorization"="Bearer sk-trae-local"; "Content-Type"="application/json"} `
  -Body $body
```

| 结果 | 说明 |
|---|---|
| 正常返回内容 | shim 没问题，问题在 AstrBot 侧配置 |
| `401` | token 对不上 |
| `429 model_queue` | 上游排队，等 |
| `402` | 额度耗尽 |
| 返回空内容 | 见 4.2 |
| 一直挂着 | 见 4.3 |

### 4.2 返回空内容

按客户端分：

| 客户端 | 常见原因 |
|---|---|
| **Trae** | 模型名用了显示名而非 `config_name`；或每个模型只在自己的 `function` 下可用 |
| **Trae（带工具调用历史）** | 历史里有 `tool_calls[].function`，上游要 `function_call`。**本插件的 shim 已内置归一化**，若仍失败说明包是旧版 |
| **WorkBuddy** | 模型 id 写错（上游不报错，直接回空） |
| **Qoder** | 用了显示名而非内部 key（`qmodel_38max` 这类） |

**Trae 的「重启后能用一阵」是典型症状**：只要那个会话出现过工具调用，坏字段就留在历史里，之后每轮都失败，直到滚出上下文窗口。

### 4.3 一直挂着不返回

上游用 **HTTP 200 + 错误帧** 表达失败，而且错误后**不关流**。

| 客户端 | 表现 | 现成处理 |
|---|---|---|
| Qoder | 10605 排队，流不关 | shim 已实现「读第一帧就判定并断流」 |
| Trae | 极少见 | |

如果确实挂住，先看 shim 日志第一帧内容。

---

## 4.4 报 `bad json` / `content check rejected`（内容审核）

### 症状

llm_pool / vision 日志里一串 `bad json`，或群里出现 `all llm targets failed`，**失败耗时集中在 3.3～3.5 秒**，几个模型的健康分被一起扣光。

### 根因

上游内容审核拒绝时返回的是 **SSE 格式**：

```
event: error
data: {"type":"error","error":{"type":"content_check_error","message":"The request contains sensitive content. ..."}}
```

旧版 shim 按 JSON 解析，于是误报成 `bad json`。**之前所有的 `bad json`，真实原因基本都是内容审核。**

### 现在的处理（11-22 起，未发版）

| 改动 | 效果 |
|---|---|
| 先按 SSE 解析再按 JSON | 日志出现 `[llm-pool][SSE-ERROR]` / `[vision-shim][SSE-ERROR]`，detail 是 `content check rejected: ...` |
| 内容审核**不扣分、不冷却** | 换模型也是同一套审核，扣分只会把整个池扣光 |
| 请求先净化 | 删掉不可见控制字符（U+1160–11FF、U+200B–200F、U+202A–202E、U+2060–2064、U+2066–2069、BOM），再删平台卡片里的空链接、非标准协议链接、markdown 图片（改成 `[图片]`） |
| 被拒请求落盘 | 完整输入写进 `plugin_data/astrbot_plugin_shim_connector/rejected-requests.jsonl`，一行一条 |

### 常见触发源

| 来源 | 特征 |
|---|---|
| 用户昵称 | 昵称里夹着韩文填充符、方向控制符等不可见字符 |
| 平台卡片 | 非标准协议链接 + URL 编码的 JSON / 斜杠命令。**会留在历史里，之后几十次请求都被拒** |

### 排查

1. 看 `plugin_data/astrbot_plugin_shim_connector/rejected-requests.jsonl` 最后几条，逐字符找可疑内容
2. 如果是新类型，补进私有适配层的净化正则
3. 改完 `/shim restart llm_pool`（或 vision）

---

## 4.5 轮换层全部候选失败（vision / llm_pool）

### 症状

机器人报「所有候选都失败」，或某个轮换层完全不出结果。

```
vision_rotator 的候选模型全部失败
```

具体是谁失败、为什么失败，看 shim 日志（见下方第 1 步）。

### 先分清：哪些能修，哪些不能

| 错误信息 | 性质 | 能否靠代码修 |
|---|---|---|
| 账号额度类错误（欠费 / 无资源包） | 账号问题 | ❌ 充值，或排到后面 |
| 配额类错误（超出上限） | 配额用尽 | ❌ 等重置，或排到后面 |
| `模型排队中` / `isQueued` | 上游繁忙 | ❌ 排到后面 |
| `empty content` | 模型返回空 | ✅ 自动降级 |
| `transport: AbortError` | 超时 | ✅ 自动降级 |
| `401 Unauthorized` | 凭据失效 | ⚠️ 重新登录客户端 |

**前三类改代码没用。** 正确做法是把它们排到优先级后面，别让它们挡住正常请求。

### 第 1 步：看 shim 日志，不是插件日志

```powershell
Get-Content "<AstrBot>\data\plugin_data\astrbot_plugin_shim_connector\vision.log" -Tail 30
Get-Content "<AstrBot>\data\plugin_data\astrbot_plugin_shim_connector\llm_pool.log" -Tail 30
```

日志里每行都带完整上游错误，直接能看出是哪一类。

### 第 2 步：统计各候选成功率

```python
import re
from collections import defaultdict

LOG = r"<AstrBot>/data/plugin_data/astrbot_plugin_shim_connector/vision.log"
stat = defaultdict(lambda: {"ok": 0, "fail": 0, "ms": [], "reasons": set()})

for line in open(LOG, encoding="utf-8"):
    m = re.search(r"\[(vision|llm-pool)-shim\] (\S+) (OK|FAIL) (\d+)ms(.*)", line)
    if not m:
        continue
    _, tid, res, ms, rest = m.groups()
    if res == "OK":
        stat[tid]["ok"] += 1
        stat[tid]["ms"].append(int(ms))
    else:
        stat[tid]["fail"] += 1
        if rest.strip(": "):
            stat[tid]["reasons"].add(rest.strip(": ")[:60])

rows = []
for tid, s in stat.items():
    total = s["ok"] + s["fail"]
    rate = s["ok"] / total * 100 if total else 0
    avg = sum(s["ms"]) // len(s["ms"]) if s["ms"] else 0
    rows.append((rate, tid, s["ok"], s["fail"], avg, s["reasons"]))

print(f"{'候选':42} {'OK':>4} {'FAIL':>5} {'成功率':>7} {'平均':>6}")
for rate, tid, ok, fail, avg, _ in sorted(rows, reverse=True):
    print(f"{tid:42} {ok:4} {fail:5} {rate:6.1f}% {avg:5}ms")

print()
for rate, tid, ok, fail, avg, reasons in sorted(rows, reverse=True):
    if reasons:
        print(f"{tid}:")
        for r in reasons:
            print(f"  - {r}")
```

输出直接告诉你该把谁排前面。

### 第 3 步：按统计结果调优先级

到插件配置 → 对应分组（「视觉轮换层」或「通用 LLM 池」）：

1. **轮换策略** 选「按优先级」
2. **优先级列表** 按成功率从高到低填 provider id
3. 用不上的（欠费、超限）**直接不填**，它们不会被尝试

例如只留两个你自己测下来最稳的（把下面的占位换成实际 id）：

```
<source_id>/<model_A>
<source_id>/<model_B>
```

不填进来的目标**不会被尝试** —— 这是跳过欠费/超限账号最直接的办法。

### 第 4 步：确认 provider 还在

```python
import json
cfg = json.load(open(r"<AstrBot>/data/cmd_config.json", encoding="utf-8-sig"))
providers = {p["id"] for p in cfg.get("provider", [])}
# 换成你 priority 列表里的那些 id
for pid in ["<source_id>/<model>", "<另一个_provider_id>"]:
    print(("OK  " if pid in providers else "MISS") + " " + pid)
```

如果 shim 启动日志里有 `跳过（provider 不存在）`，就是这个原因。

### 第 5 步：看实时健康状态

```bash
curl -H "Authorization: Bearer sk-vision-local" http://127.0.0.1:8791/healthz
curl -H "Authorization: Bearer sk-llm-pool-local" http://127.0.0.1:8792/healthz
```

返回里有：

```json
{
  "strategy": "priority",
  "fail_threshold": 2,
  "targets": [
    {"rank": 1, "id": "...", "cooling": false, "degraded": false, "ok": 148, "fail": 8}
  ]
}
```

- `rank` —— 当前实际尝试顺序
- `cooling` —— 是否在冷却期
- `degraded` —— 是否因连续失败被排到最后

### 参考：怎么决定顺序

**没有通用最优顺序** —— 取决于你自己的账号额度、上游当时的负载。

做法：

1. 跑一段时间的 shim 日志
2. 用上面第 2 步的脚本统计各候选成功率
3. 按你自己的统计结果排 `priority` 列表

一般规律（不保证适用你的账号）：

- 你主力用的那家客户端，通常最稳
- 免费档 / 试用档的模型容易碰到配额上限
- 排队类错误（`isQueued`）多发于高峰期，和账号关系不大


### 补充：v1.7.9 之后新增的几种情况

| 现象 | 原因 | 处理 |
|---|---|---|
| 识图返回一句「我无法描述这张图」 | 上游拒答（HTTP 200 + 正常结构） | v1.7.9 起自动识别为失败：扣 12 分、冷却 30s、换下一个 |
| 第一个目标卡满，后面全部 `AbortError` 秒失败 | 旧版单目标固定 120s 超时 | v1.7.9 起按剩余预算分配（默认总预算 100s），11-20 起单目标下限 15s；可调 `VISION_CALLER_BUDGET_MS` / `VISION_TARGET_MIN_MS` / `VISION_TARGET_MAX_MS` |
| `thinking only (max_tokens too small)` | 推理模型的思考过程吃光了 `max_tokens` | 别把 `max_tokens` 设小；Anthropic 分支默认 8192 |
| 识图全部返回空 | `max_tokens` 太小（实测 800 时全空） | 至少 8192 |
| `inline image exceed...` / `inline image de...` | 图太大 / 太小 | 测试用 200KB～1.5MB 的图 |
| 启动日志 `跳过（provider 不存在）` | priority 里写了不存在的 provider | 删掉，或先把 provider 补上 |
| `bad json` / `content check rejected` | 内容审核 | 见 4.4 |

---

## 4.6 Anthropic 协议（`proto_map`）

- llm_pool（v1.7.11）和 vision（11-21，未发版）都支持**逐目标**切到 Anthropic Messages 协议。配置项「协议（逐目标）」`proto_map`，格式 `完整 provider id=anthropic`，逗号分隔；留空全部走 OpenAI。
- **用完整 provider id，不是模型名。**
- `proto_map` 在启动 shim 时通过环境变量（`LLM_POOL_PROTO` / `VISION_PROTO`）注入，**改完必须重启对应 shim**，只 reload 插件不够。
- **测速要带 tools 测**：`intern-s2` 不带 tools 时测出 Anthropic 慢 4 倍，带 tools 反而更快，结论相反。群聊场景 AstrBot 一定带 tools。
- 批量测模型要用**临时端口实例逐个强制单目标**，否则 auto_tune 会让最高分的模型接走所有请求，其他模型根本测不到。

---

## 5. 按客户端速查

> 模型数以插件页「模型名册」实拉为准。v1.7.11 的 `metadata.yaml` 写的是 WorkBuddy 21 / Trae 18 / Qoder 36，共 75 个候选。

### WorkBuddy

| 项 | 值 |
|---|---|
| 端口 | 8787（国内，`WB_SHIM_PORT`）/ 8790（国际 `workbuddy_intl`，同一个 `workbuddy-shim.mjs` + `WB_REGION=global`） |
| 依赖 | WorkBuddy **桌面端**必须装着（解密要问 app 要 at-rest 密钥） |
| 凭据 | 账号池 vault `<AstrBot>/data/plugin_data/astrbot_plugin_shim_connector/workbuddy-vault/{cn,global}/`；桌面端 `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`（国际版 `workbuddy-desktop-ai.info`） |
| 国内域名 | `www.codebuddy.cn`（chat / 名册 / billing 都走这里，2026-11-10 起）。回滚用 `WB_CN_CHAT_BASE` / `WB_CN_BILLING_BASE` |
| 模型 | `space-bunny` 默认，另有 hy3 / hy4 / deepseek / minimax / glm / kimi 等 |

**特有坑**：

- **桌面端只存当前登录的那一个账号**，切号后旧 token 就没了。要多账号用账号池（扫码 / 「检测本地账号」导入）。
- **额度用尽**（`14018` / `1113` / `6004` / `6005`）：该账号冷却 30 分钟，换同区下一个；同区没了再跨区（`WB_CROSS_REGION=0` 关闭）。响应头 `X-WB-Fallback: account-switch | cross-region` 能看出走没走兜底。
- **401**：同一个账号可能散落在多个 vault 位置，要全部核对；JWT 的 `exp` 没到期 ≠ token 有效（服务端会主动作废），只能实际调一次判断。完整流程见 SKILL.md「账号池排查流程」。
- 上游错误码：`11101` = chat 没用 `stream:true` 或 `tool_choice` 传了对象；`11128` = 用了 `role:developer`；`11140` = 多半没带 `X-User-Id`。
- 桌面端升级后加密格式可能变 → shim 报 keyId 不匹配。等 shim 更新或提 issue。
- 国际版 `WorkBuddyAI.exe` 在 `WorkBuddyAI` 目录下，插件会自动探测。

### Trae

| 项 | 值 |
|---|---|
| 端口 | 8788（`TRAE_SHIM_PORT`） |
| 依赖 | Trae 桌面端登录态 |
| 凭据 | **v1.2.0 起自动发现**：读 `%APPDATA%\Trae CN\User\globalStorage\storage.json` 的 `iCubeAuthInfo` 并解密；账号池 vault `trae-vault/`；`TRAE_AUTH_FILE` 只在自动发现失败时作为覆盖 |
| 模型 | `DeepSeek-V4-Flash-Official` 最稳 |

**特有坑**：

- ~~`TRAE_AUTH_FILE` 必须设~~ —— v1.2.0 起不用设。「检测本地账号」扫不到时，先确认 Trae 桌面端已登录，还不行再手动设 `TRAE_AUTH_FILE`。
- 每个模型绑自己的 `function`（`solo_work_lite` / `solo_agent`），shim 已内置映射。
- `content` 必须是数组，不能是字符串（上游 4001）。

### Qoder

| 项 | 值 |
|---|---|
| 端口 | 8789（`QODER_SHIM_PORT`） |
| 依赖 | Qoder 桌面端登录态 |
| 凭据 | `%APPDATA%\com.qodercn.app.stable\auth.v1.dat`（OSCrypt + DPAPI 解密）；账号池 vault `qoder-vault/{qoder-cn,qoder}/` |
| 模型 | 约 36 个（国内 `qoder-cn/*` + 国际 `qoder/*`），用内部 key，如 `qoder-cn/qmodel_38max` |

**特有坑**：

- 国际区（`qoder/xxx`）经常全模型排队（10605），不是本地问题。
- `/v1/models` 要实时拉上游，慢（10s+），curl 加 `--max-time 30`。
- **`/v1/models` 403**（11-22 起，未发版）：401/403 不再让整个接口 502，而是该区返回空列表并缓存，另一个区照常返回，返回体的 `_errors` 字段写明哪个区挂了。处理：打开 Qoder 桌面端对应区重新登录，刷新 `auth.v1.dat`。
- 桌面端每区只有一个登录位。在客户端切号后再点一次「检测本地账号」，账号池才会多一个。
- COSY 签名的 AES key 每次随机，无法复用。

### vision / llm_pool（轮换层）

| 项 | vision | llm_pool |
|---|---|---|
| 端口 | 8791（`VISION_SHIM_PORT`，**不是** `VISION_PORT`） | 8792 |
| provider | `vision_rotator/vision-auto` | `llm_pool/llm-pool-auto` |
| 顺序来自 | 插件配置 `vision.priority` | 主链 `cmd_config.json` → `agent_runner.config.model.fallback_provider_ids` |
| 改主链会影响它吗 | ❌ | ✅ |

**特有坑**：

- **两个轮换层的顺序来源不同，别当成一份。** 之前出过把两个都绑到主链、vision 顺序被文本 fallback 带跑的 bug。
- **改顺序必须走插件页「轮换层 → 保存并重启」或 Web API `rotation-save`，不要直接改 `cmd_config.json`。** 插件注册 provider 时 `create_provider` 会调 `save_config()`，把 AstrBot 内存里的旧配置整个写回磁盘，手改的 `fallback_provider_ids` 会被覆盖（11-21 踩过三次）。`rotation-save` 返回里 `mainSynced` 和 `restarted` 都必须是 `true`，再看 shim 启动日志里的目标列表确认顺序。
- llm_pool 的顺序是「主链 `fallback_provider_ids` 优先，插件配置 `llm_pool.priority` 只作备选」，**只改插件配置不生效**。
- vision / llm_pool 依赖 `ASTRBOT_CONFIG` 环境变量（插件启动时注入）。手动跑这两个 shim 时没设，会启动即退出。
- 健康分自动调节（v1.5.0）：成功 +5 / 超时 −25 / 其他失败 −12，范围 0～100，初始 70，存在 `plugin_data/astrbot_plugin_shim_connector/vision-health.json` / `llm-pool-health.json`，重启不丢。
- Web API `health?name=vision` 返回里 `rank` ≠ `base_rank`，就说明自动调节在起作用；`reset-health` 一键重置。
- 上游本来就慢（识图 10～20 秒）时，可以把「超时扣分」调小到 10～15。

---

## 6. 日志在哪看

| 层 | 位置 | 看什么 |
|---|---|---|
| 插件 | AstrBot 面板「日志」 | 搜 `shim_connector` |
| **shim** | **`/shim logs <名称>`**，或 `plugin_data/astrbot_plugin_shim_connector/<名称>.log` | 启动日志、上游错误、秒退原因 |
| AstrBot 模型调用 | 面板日志 | 搜 provider id |
| shim 秒退 / 意外退出 | AstrBot 日志搜 `启动后立即退出` / `意外退出` | 插件已自动附上日志尾部 |
| 被拒请求 | `plugin_data/astrbot_plugin_shim_connector/rejected-requests.jsonl` | 内容审核拒绝时的完整输入（11-22 起） |
| 轮换层健康分 | `plugin_data/astrbot_plugin_shim_connector/vision-health.json` / `llm-pool-health.json`，或 Web API `health?name=vision` | 当前排序、冷却、连续失败 |
| 耗费统计 | `plugin_data/astrbot_plugin_shim_connector/*-cost.json`，或 Web API `cost` | 调用数、失败数、credit |

**AstrBot 日志会自动轮转**：死循环之类的刷屏事故后，当前日志可能只剩一小段，要精确统计得看 `logs/` 下的归档文件。

---

## 7. 一键自检脚本

把下面存成 `check.ps1`，跑一遍就知道哪层断了：

```powershell
$ErrorActionPreference = "Continue"
$shims = @(
  @{ Name="WorkBuddy";    Port=8787; Token="sk-workbuddy-local" },
  @{ Name="Trae";         Port=8788; Token="sk-trae-local" },
  @{ Name="Qoder";        Port=8789; Token="sk-qoder-local" },
  @{ Name="WorkBuddyIntl";Port=8790; Token="sk-workbuddy-intl" },
  @{ Name="Vision";       Port=8791; Token="sk-vision-local" },
  @{ Name="LLM-Pool";     Port=8792; Token="sk-llm-pool-local" }
)

Write-Host "=== 1. 端口 ===" -ForegroundColor Cyan
foreach ($s in $shims) {
  $open = Test-NetConnection -ComputerName 127.0.0.1 -Port $s.Port -InformationLevel Quiet -WarningAction SilentlyContinue
  Write-Host ("  {0,-12} :{1}  {2}" -f $s.Name, $s.Port, $(if ($open) {"OPEN"} else {"CLOSED"}))
}

Write-Host "`n=== 2. healthz ===" -ForegroundColor Cyan
foreach ($s in $shims) {
  try {
    $r = Invoke-RestMethod "http://127.0.0.1:$($s.Port)/healthz" -TimeoutSec 3
    Write-Host ("  {0,-12} OK" -f $s.Name) -ForegroundColor Green
  } catch { Write-Host ("  {0,-12} FAIL" -f $s.Name) -ForegroundColor Red }
}

Write-Host "`n=== 3. models ===" -ForegroundColor Cyan
foreach ($s in $shims) {
  try {
    $r = Invoke-RestMethod "http://127.0.0.1:$($s.Port)/v1/models" `
      -Headers @{Authorization="Bearer $($s.Token)"} -TimeoutSec 20
    Write-Host ("  {0,-12} {1} models" -f $s.Name, $r.data.Count)
    $r.data | Select-Object -First 3 | ForEach-Object { Write-Host ("     " + $_.id) }
  } catch { Write-Host ("  {0,-12} FAIL: {1}" -f $s.Name, $_.Exception.Message) -ForegroundColor Red }
}

Write-Host "`n=== 4. node ===" -ForegroundColor Cyan
$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) { Write-Host "  " $node.Source -ForegroundColor Green }
else { Write-Host "  未找到 node" -ForegroundColor Red }
```

---

## 8. 已知限制（不是 bug，别再试）

| 限制 | 说明 |
|---|---|
| 改 `main.py` 要重启 AstrBot | Python 模块有缓存，reload 插件不一定生效；改框架代码（`astrbot/core/...`）必须整个重启 |
| 改 shim 脚本要重启那个 shim | `/shim restart` 或 Web API `restart`。v1.4.0 起单个 shim 热启停，不影响其他 shim |
| 环境变量类配置要重启 shim | `proto_map`、健康分参数等都是启动时注入的 |
| 热停用不持久 | WebUI / API 停止只对本次运行有效；要永久停用，去配置页关掉对应 shim 的「启用」 |
| 旧 provider 不会全部自动删 | 通过 WebUI / API 停止时会注销该 shim 的 provider（v1.4.0）；v1.0.0 留下的 `shim_*` 等仍需手动清 |
| 端口冲突不自动换 | 固定端口，冲突时改配置 |
| Qoder 模型多但慢 | 约 36 个，`/v1/models` 10s+ |
| WorkBuddy 依赖桌面端 | 没装 app 就解不开凭据 |
| 日志只有 2MB 滚动 | 超了只留 `.log.1` 一份，没做多份归档 |

---

## 9. 升级 / 回滚

### 升级

插件页重新安装即可。旧 shim 进程不会自动杀，装完执行：

```
/shim stop
/shim start
```

（或插件页「启动全部」。）新版本改了 `main.py` 的话，还要重启 AstrBot。

**注意**：

- **备份不要放在 `data/plugins/` 里**，否则会被当成残缺插件反复加载（见 1.5）。
- v1.7.7 起账号凭据存在 `<AstrBot>/data/plugin_data/astrbot_plugin_shim_connector/{workbuddy,trae,qoder}-vault/`，插件更新不会覆盖。老版本放在 `shims/.vault*` 里的凭据，`initialize` 时如果目标目录为空会自动搬过去，并把权限收紧到仅当前用户。

### 回滚

从 GitHub 拉指定 tag 重装。**当前版本 `v1.7.11`（2026-11-21）**。

### 版本要点（只列和排障有关的）

| 版本 | 变化 |
|---|---|
| 1.1.0 | shim 3 → 6 个；provider id 改为 `<source_id>/<model>`；shim 日志落盘 + `/shim logs` |
| 1.2.0 | Trae 凭据自动发现，`TRAE_AUTH_FILE` 改为可选 |
| 1.3.x | 每个 shim 可勾选注册哪些模型；总闸 + 分开关 |
| 1.4.0 | Web API 热启停；停止时自动注销 provider |
| 1.4.1 | 换端口遇到端口被占不再假装成功 |
| 1.5.0 | vision / llm_pool 健康分自动调节 |
| 1.5.4 | WorkBuddy 额度用尽自动跨区 |
| 1.6.0 | WorkBuddy 多账号池、扫码登录、余额查询、WebUI 页面 |
| 1.6.4 | 轮换层可视化编辑 |
| 1.7.0 | Trae / Qoder 账号池；看门狗；WorkBuddy 国内域名统一 `www.codebuddy.cn` |
| 1.7.1 / 1.7.4 | 修看门狗误判导致的反复重启 |
| 1.7.3 | shim 跟随 AstrBot 退出，不留孤儿进程 |
| 1.7.5 / 1.7.6 | shim 没跑时也能「检测本地账号」；Trae / Qoder 桌面端也能扫 |
| 1.7.7 | 凭据迁到 `plugin_data`，权限收紧 |
| 1.7.9 | vision 拒答检测；单目标超时改为动态预算 |
| 1.7.10 | 「启动全部」按钮；加载 15 秒后补偿启动；账号接口自动拉起 shim |
| 1.7.11 | llm_pool 支持 Anthropic 协议（`proto_map`） |
| 11-21～22（未发版） | vision 支持 Anthropic；SSE 错误解析 + 内容审核不扣分 + 输入净化；Qoder 403 不再整体 502；shim 退出日志分级 |

> 从 v1.0.0 升上来的：旧的 `shim_*` provider 不会自动删，可手动清理。

---

## 10. 收集信息给维护者

报问题时请附上：

1. `/shim` 的输出
2. `check.ps1` 的完整输出
3. `/shim logs <出问题的那个>` 的输出
4. AstrBot 日志里含 `shim_connector` 的行
5. 哪个客户端、什么模型、错误表现（空/超时/报错码）
6. 插件版本（`metadata.yaml` 的 `version`）
7. 轮换层问题：Web API `health?name=vision` 或 `health?name=llm_pool` 的输出

---

## 11. 附录：shim 日志落盘的设计记录（v1.1.0，历史资料）

> 本节从「待实现施工单」改为「实现记录」。
> **v1.1.0 已按下面的设计落地**，此节保留作为设计说明与维护参考。

### 11.1 改造前的问题

`main.py` 启动 shim 时把输出直接丢弃：

```python
proc = subprocess.Popen(
    [node, str(script)],
    cwd=str(script.parent),
    env=env,
    stdout=subprocess.DEVNULL,   # ← 这里丢了
    stderr=subprocess.DEVNULL,   # ← 这里丢了
    creationflags=creation,
)
```

后果：

| 表现 | 影响 |
|---|---|
| 插件日志里看不到 shim 的报错 | 排障必须先手动跑 shim（见 2.2） |
| 凭据解密失败、端口冲突、上游拒绝，全部静默 | 用户只看到「机器人不回话」 |
| 事后无法回溯 | 出问题那次没抓住，就查不到了 |

### 11.2 目标（全部已达成）

1. 每个 shim 的 stdout+stderr 写入独立日志文件
2. 文件按大小滚动，避免无限增长
3. 提供 `/shim logs [名称]` 命令，直接在聊天里看最近 N 行
4. 失败原因能出现在插件日志里（至少摘要）

### 11.3 实际实现（与原建议一致）

**A. 日志路径**

建议放在 AstrBot 的插件数据目录，不要放插件源码目录（升级会被覆盖）：

```
<AstrBot>/data/plugin_data/astrbot_plugin_shim_connector/
├── workbuddy.log        ├── workbuddy_intl.log
├── trae.log             ├── vision.log
└── qoder.log            └── llm_pool.log
```

取路径的方式参考其它插件（如 `meme_manager` 用了 `PLUGIN_DATA_DIR`）。
若 AstrBot 没有现成 helper，用 `Path(AstrBotConfig 所在目录)/../plugin_data/...` 推导，并 `mkdir(parents=True, exist_ok=True)`。

**B. 启动时重定向**

把 `DEVNULL` 换成文件句柄：

```python
log_path = self._log_path(name)
log_file = open(log_path, "ab", buffering=0)   # 追加二进制，避免编码问题
proc = subprocess.Popen(
    [node, str(script)],
    cwd=str(script.parent),
    env=env,
    stdout=log_file,
    stderr=subprocess.STDOUT,   # 合并到同一个文件
    creationflags=creation,
)
log_file.close()   # 父进程关掉自己的句柄，子进程仍持有
```

**注意**：Windows 下 `node` 输出是 UTF-8，用 `"ab"` 追加二进制最稳，避免 GBK 编码错误。

**C. 写入分隔头**

每次启动前写一行，方便区分不同次运行：

```python
with open(log_path, "ab") as fh:
    fh.write(f"\n===== {datetime.now().isoformat()} 启动 {name} (:{port}) =====\n".encode("utf-8"))
```

**D. 滚动**

简单做法：启动前检查文件大小，超过 2MB 就改名为 `.log.1`（覆盖旧的）：

```python
MAX_LOG_BYTES = 2 * 1024 * 1024
if log_path.exists() and log_path.stat().st_size > MAX_LOG_BYTES:
    backup = log_path.with_suffix(".log.1")
    if backup.exists():
        backup.unlink()
    log_path.rename(backup)
```

**E. `/shim logs` 命令**

```
/shim logs              # 默认看所有 shim 各最后 20 行
/shim logs trae         # 只看 trae
/shim logs trae 50      # trae 最后 50 行
```

实现要点：

- 读文件尾部，不要整文件读入（日志可能很大）
- 输出前把行数限制在合理范围（建议 200 行上限）
- 结果用 `event.plain_result()` 返回；太长时截断并提示完整路径

**F. 失败摘要进插件日志**

shim 启动后 2~3 秒内，检查进程是否还活着：

```python
await asyncio.sleep(2.5)
if proc.poll() is not None:
    tail = self._tail(log_path, 15)
    logger.error(
        f"[shim_connector] {name} 启动后立即退出 (code={proc.returncode})\n{tail}"
    )
```

这比让用户自己去翻文件友好得多——**大多数失败都发生在启动瞬间**。

### 11.4 验收结果（v1.1.0 实测）

| # | 检查 | 结果 |
|---|---|---|
| 1 | 正常启动 trae | ✅ `trae.log` 里有 `listening on http://127.0.0.1:8788/v1` |
| 2 | shim 失败 | ✅ 插件日志出现 `启动后立即退出 (code=N)` + 日志尾部 15 行 |
| 3 | `/shim logs` | ✅ 显示所有 shim 各 20 行 |
| 4 | `/shim logs trae 10` | ✅ 只显示 trae 最后 10 行 |
| 5 | 反复 restart | ✅ 持续追加，每次写分隔头；超 2MB 滚动 |
| 6 | 中文日志 | ✅ 用 `"ab"` 二进制模式，不乱码 |

**实际日志样例**：

```
===== 2026-10-29 11:48:44 启动 workbuddy (:8787) =====
[workbuddy-shim] listening on http://127.0.0.1:8787/v1  (region=cn)
[workbuddy-shim] chat 200 1957ms
[workbuddy-shim] chat 200 1632ms
```

### 11.5 不要做的事

- **不要把日志写进插件源码目录** —— 插件升级会整个目录替换，日志会丢
- **不要用 `subprocess.PIPE` 然后不读** —— 管道缓冲区满会阻塞 shim，导致假死
- **不要每次请求都写日志** —— 只在启动/关键错误写，否则文件迅速膨胀

### 11.6 实际改动位置（已落地）

| 文件 | 函数 | 改了什么 |
|---|---|---|
| `main.py` | `_start_shim` | ✅ `DEVNULL` → 文件句柄；加滚动与分隔头 |
| `main.py` | `_start_shim` | ✅ 启动后 2.5s 检查存活（`_check_started`）|
| `main.py` | `shim_cmd` | ✅ 增加 `logs` 分支 |
| `main.py` | 新增 | ✅ `_log_path` / `_log_dir` / `_rotate_log` / `_tail` / `_check_started` |
| `main.py` | 常量 | ✅ `MAX_LOG_BYTES = 2MB`、`MAX_LOG_TAIL_LINES = 200` |
| `README.md` | 功能表 | 待补 |

### 11.7 v1.1.0 的其它改动（超出本节范围）

除了日志，v1.1.0 还做了：

| 改动 | 说明 |
|---|---|
| shim 从 3 个扩到 6 个 | 新增 `workbuddy_intl` / `vision` / `llm_pool` |
| provider id 改造 | 从 `shim_trae_0` 改成 `trae_shim/<model>`（AstrBot 原生两层结构） |
| 修 `already exists` 误报 | 存在性检查要同时查 `default_conf` 和 `inst_map` |

详见 SKILL.md 的「provider 是怎么注册的」一节。

---

## 12. Web API 速查（v1.4.0 起）

地址：

```
http://127.0.0.1:6185/api/v1/plugins/extensions/astrbot_plugin_shim_connector/<接口>
```

需要带已登录面板的 token（`Authorization: Bearer <WebUI token>`）。6185 是本机面板端口。

> 部分旧文档和示例写的是 `/api/plug/astrbot_plugin_shim_connector/<接口>`，那是旧路径。以上面带 `v1` 的路径为准（AGENTS.md「插件 API 路径」：少了 `v1` 会 404）。

| 类别 | 接口 |
|---|---|
| 启停 | `status`（GET）；`start` / `stop` / `restart` / `toggle`（POST，请求体 `{"name":"trae"}`）；`start-all`（POST） |
| 环境 | `node/check`（GET） |
| 模型 | `catalog` / `models`（GET）；`refresh-models` / `select-models`（POST） |
| 账号池 | `accounts` / `accounts/current` / `accounts/scan`（GET）；`accounts/import` / `accounts/switch` / `accounts/delete` / `accounts/test`（POST）。都支持 `?shim=workbuddy\|trae\|qoder` |
| 扫码登录 | `login/start`（POST）；`login/poll`（GET） |
| 轮换层 | `rotation-targets`（GET）；`rotation-save`（POST）；`health?name=vision\|llm_pool`（GET）；`reset-health`（POST）；`auto-tune`（GET / POST） |
| 耗费 | `cost`（GET）；`cost/reset`（POST） |

例：

```bash
curl -H "Authorization: Bearer <WebUI token>" \
  http://127.0.0.1:6185/api/v1/plugins/extensions/astrbot_plugin_shim_connector/status

curl -X POST -H "Content-Type: application/json" -H "Authorization: Bearer <WebUI token>" \
  -d '{"name":"vision"}' \
  http://127.0.0.1:6185/api/v1/plugins/extensions/astrbot_plugin_shim_connector/restart
```

---

## 13. 给 AI 的排障纪律（摘要，完整见 `AGENTS.md` / `SKILL.md`）

- **不准关闭或重启 AstrBot**，除非用户明确说。验证代码只重启单个 shim，或起临时端口的独立实例。
- 没明确说「推送 / 上传 / 提交 github」就不 `git push`；版本号只在发布时按用户指定的升。
- **排查 OneBot 反向 ws 时，不要用模拟客户端连生产端口**（6199），会抢走 NapCat 的会话，让真实调用更卡。
- 机器人整体不回话、API 全部超时，先怀疑 NapCat 假死（TCP 还连着但不响应），重启 NapCat 往往就好。
- 说「测过了」必须用真实配置、真实上游跑过。
- 改代码要同时同步源码和部署目录，换行符别混（出过 `\r\r\n`）；同步只能「源码 → 部署」，不能反向写回。
