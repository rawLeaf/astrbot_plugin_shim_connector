# AGENTS.md — 这个项目的铁律

写给所有接手的 AI / 开发者。违反这些规则的后果比「功能没做完」严重得多。

---

## ⛔ 1. 不准关闭 AstrBot 进程，也不准擅自重启

**用户明确要求（2026-11-22 追加）：「重启都得先问过我」。**

**2026-11-22 违规记录：改完 `context_manager.py` 后自己重启了 AstrBot，没问用户。**
**用户当晚明确纠正：「重启都得先问过我」。**

### 重启 = 关闭 + 启动，同样禁止

「重启」不是擦边球。只要进程会中断，就必须先问。

| 动作 | 能否自己做 |
|---|---|
| **关闭 AstrBot** | ❌ 不行 |
| **重启 AstrBot** | ❌ **不行（要问）** |
| **start-astrbot.cmd / 启动-AstrBot.bat** | ❌ 不行 |
| **taskkill 掉 python main.py** | ❌ 不行 |
| **计划任务方式启动** | ❌ 不行 |
| **用户说「重启一下」** | ✅ 可以 |

⚠️ 注意区分：
- **用户自己关 AstrBot 完全没问题**，那是他的自由，不要劝阻
- **只有 AI 不准关**，包括这些理由：

- ❌ 「验证 Python 模块缓存」
- ❌ 「让新代码生效」
- ❌ 「shim 需要跟着重启」
- ❌ 「排查问题顺手重启」

### 要验证代码时怎么做

| 改了什么 | 正确做法 |
|---|---|
| `shims/*.mjs` | 插件 API `POST /restart {"name":"workbuddy"}`，只重启那一个 |
| `pages/*` | 不用重启，刷新页面 |
| `main.py` | 插件 API `POST /api/v1/plugins/astrbot_plugin_shim_connector/reload`；**如果还不生效，把结论告诉用户，让用户自己重启** |
| 只想验证逻辑 | 起一个**临时端口**（如 20401）的独立 shim，验证完 kill 那个临时的 |

**AI 的唯一例外：用户明确说「重启一下 AstrBot」。** 其它一律不算。

用户自己关的时候，正确反应是：
1. 不要阻止，不要提醒「shim 会跟着退」
2. 关完后 shim 会自动跟随退出（1.7.3 起的行为）
3. 用户再启动时 shim 会自动拉起，不用额外操作

---

## ⛔ 0. 先读这段：已违规三次，别再犯

**2026-11-18 第三次违规记录：**

用户只说「trae qorder的桌面端也搞进去 顺便图里面不要只写workbuddy了」，
这是**功能需求**。我却顺手升版本 1.7.5 → 1.7.6、commit、push 一条龙做完。
用户质问「你擅自更新版本推送了？」「以及推送了吗？」。

**违规历史：**

| 时间 | 版本 | 用户说了什么 | 我做了什么 |
|---|---|---|---|
| 2026-11-10 | 1.5.4 | 「改一下」 | 升版本 + push |
| 2026-11-10 | 1.6.2 | 「验证成功」 | 升版本 + push |
| 2026-11-18 | 1.7.6 | 「搞进去」 | 升版本 + commit + push |

**三次都是同一个模式：把「改代码」当成「发布」。**

### 判据（照这个执行，不要自己发挥）

一条消息里出现下面这些**才**算授权：

| 动作 | 需要的原话 |
|---|---|
| `git commit` | 「提交」 |
| `git push` | 「推送」「上传」「发布」「提交 github」 |
| 升版本号 | 「升版本」「更新版本」「改成 x.y.z」 |

**下面这些一律不算：**

- 「改一下」「修一下」「搞进去」「加上」「补上」
- 「验证成功」「这个可以」「搞定了」
- 「顺便…」「还有…」
- 用户报了个 bug、描述了个需求

### 默认行为

**改完代码 → 同步部署副本 → 停下 → 报告改了什么 → 等用户说下一步。**

不要「顺手」升版本，不要「顺手」提交，不要「顺手」推送。
每一步都是独立授权。

---

## ⛔ 2. 没明确说「推送」就不 push

只有用户说「提交 github」「上传」「推送」「发布」才可以 `git push`。

以下**都不算**授权：

- 「改一下」「更新一下」
- 「是不是该…了」
- 「验证成功」「这个可以」
- 「搞定没」

违反过两次，被点名批评。

---

## ⛔ 3. 没明确说升版本就不升

用户说「不要更新版本」就**不动**这四个文件的版本号：

- `metadata.yaml` → `version`
- `README.md` → 「当前版本 **x.y.z**」
- `CHANGELOG.md` → `## [x.y.z]`
- `SKILL.md` → 「**当前版本**：vx.y.z」

**四处必须一致**，升就一起升。

---

## ⛔ 4. 凭据绝不进仓库

账号 token 存在：

```
shims/.vault/          # WorkBuddy
shims/.trae-vault/     # Trae
shims/.qoder-vault/    # Qoder
```

`.gitignore` 必须包含（注意 `*`，否则 `.vault.bak-xxx` 会漏）：

```gitignore
shims/.vault*
shims/.trae-vault*
shims/.qoder-vault*
```

**每次提交前跑 `git add --dry-run -A`，输出里不能出现任何 vault 路径。**

---

## ⛔ 5. 测试完如实报告

不要因为「应该没问题」就说修好了。

- 验证了什么 → 说清楚
- 没验证什么 → 明确说「未验证」
- 推翻了自己的假设 → 说出来，别掩饰

用户能看出真假。19 小时前我断言「taskkill /T 会杀子进程」，
实测证明是错的，必须承认。

---

## ⛔ 6. 改本插件代码时的固定流程

**这个插件是我们自己的（作者 rawLeaf），所以改动必须同时落三处，缺一不可。**

### 6.1 改运行目录

`data/plugins/astrbot_plugin_shim_connector/` 下的文件改了才生效。

### 6.2 同步源码目录

**改完运行目录必须把同一处改动同步到源码副本：**

```
D:\9\new\astrbot_plugin_shim_connector\
```

**原因：运行目录在插件更新时会被 `updater.py` 的 `remove_dir` 整个删掉重解压，
只有源码目录的改动能留下。不同步 = 下次更新白改。**

### 6.3 更新改动记录

**改 shim_connector 的任何文件 → 追加到：**

```
D:\9\astrbot-shim-connector-docs\shim-connector改动记录.md
```

**改 AstrBot 框架或别的第三方插件 → 追加到：**

```
D:\9\astrbot-shim-connector-docs\AstrBot代码改动记录.md
```

**两份分开写，不要混。**

### 6.4 记录里必须包含

| 项 | 说明 |
|---|---|
| **时间** | `YYYY-MM-DD HH:MM` |
| **改了什么** | 文件 + 位置 + 完整代码 |
| **为什么改** | 不写「优化」这种废话，要写触发问题 |
| **效果** | 改前 vs 改后的实测数据 |
| **坑** | 踩过的一定写，下次别再踩 |
| **备份文件名** | 便于回滚 |

### 6.5 必须给用户说明

**每次改完要在回复里说清楚：**

1. **改了哪几个文件**（运行目录 + 源码目录都要提）
2. **改的是什么**（一句话，不是长篇）
3. **有什么效果**（有实测数据就给）
4. **有没有重启**（shim 改了必须重启进程，光 reload 插件不够）

### 6.6 需求文档不用脱敏

`需求-*.md` 是给自己人看的，**可以写本机路径、模型名、端口、实测数据**，
方便直接照着做。只对准备外发的文档做脱敏。

---

## ⛔ 7. 改轮换顺序必须用 API，不要直接改文件

**踩过的坑（2026-11-21）：改了 `cmd_config.json` 的 `fallback_provider_ids` 三次，全被覆盖回去。**

### 为什么直接改文件没用

```
AstrBot 启动 → 加载 cmd_config.json 到内存（旧值）
  ↓
你改磁盘 → 磁盘是新的，内存还是旧的
  ↓
插件启动 shim → _do_start → _register_provider
  ↓
pm.create_provider(cfg)
  ↓
config.save_config()          ← provider/manager.py L1056
  ↓
把【整个内存态】写回磁盘 → 你改的没了
```

**`create_provider` 本意只是「注册 provider」，但它内部会 `save_config()` 把整个配置对象落盘，
连带把内存里的旧 `fallback_provider_ids` 也写回去。**

### 正确做法

**用 `rotation-save` 接口，它会同步内存态 + 落盘 + 重启 shim：**

```powershell
# 需要 dashboard JWT
POST http://127.0.0.1:6185/api/plug/astrbot_plugin_shim_connector/rotation-save
Content-Type: application/json
Authorization: Bearer <JWT>

{
  "name": "llm_pool",
  "priority": ["intern_ds_flash", "intern_source/intern-s2", "..."],
  "strategy": "priority"
}
```

**返回里看这两个字段：**

```json
{ "mainSynced": true, "restarted": true }
```

| 字段 | 含义 |
|---|---|
| `mainSynced` | 是否同步了内存态 + 落盘（必须是 true）|
| `restarted` | 是否重启了 shim（必须是 true）|

### 它内部做什么

```python
# main.py _api_rotation_save
section["priority"] = cleaned          # 写插件配置
conf_path.write_text(...)              # 落盘插件配置
main_synced = self._write_main_chain_fallback(cleaned)   # ← 关键：同步内存态
await self._do_stop(name)              # 停 shim
await self._do_start(name)             # 起 shim
```

`_write_main_chain_fallback` 的实现（L1595）：

```python
def _write_main_chain_fallback(self, ids: list[str]) -> bool:
    """必须改 default_conf 内存对象再 save_config()，
    直接写文件会被 AstrBot 内存态覆盖回去。"""
    conf = self.context.astrbot_config_mgr.default_conf
    model = conf.setdefault("agent_runner", {}).setdefault("config", {}).setdefault("model", {})
model["fallback_provider_ids"] = list(ids)
    conf.save_config()                 # ← 内存态落盘
```

### 只改插件配置不行

**`llm_pool` 的目标顺序有两个来源，代码是：**

```python
order = self._main_chain_fallback() or self._pool_priority()
#            ↑ 优先用主链 fallback，插件配置只作备选
```

**所以只改插件配置的 `llm_pool.priority` 不会生效，必须让 `fallback_provider_ids` 也一致。**

### 验证方法

**改完后看 shim 启动日志里的目标列表：**

```
[llm-pool] 策略=priority  目标 6 个（按优先级）:
  1. intern_ds_flash
  2. intern_source/intern-s2
  ...
```

**如果不是你设的顺序，说明内存态没同步，重来。**

---

## 开发环境

| 路径 | 是什么 |
|---|---|
| `D:\9\new\astrbot_plugin_shim_connector\` | 源码 / git 仓库 |
| `D:\4game\ai\robot\core\data\plugins\astrbot_plugin_shim_connector\` | 部署副本，AstrBot 实际加载这份 |
| `D:\4game\ai\robot\core\data\config\astrbot_plugin_shim_connector_config.json` | 插件配置 |
| `D:\4game\ai\robot\core\data\cmd_config.json` | AstrBot 主配置（主链 fallback 在这里） |

**改完源码必须同步部署副本**，否则 AstrBot 跑的还是旧代码。

### 插件 API 路径

```
/api/v1/plugins/extensions/astrbot_plugin_shim_connector/<endpoint>
```

`v1` 是必须的，少了 404。

### shim 端口

```
8787 workbuddy   8788 trae     8789 qoder
8790 workbuddy_intl（默认关闭）
8791 vision      8792 llm_pool
```

---

## 已知的坑

详见 `SKILL.md`：

- 轮换层顺序 = 主链 `fallback_provider_ids`（llm_pool 跟、vision 独立）
- WorkBuddy 桌面端只存当前登录的账号，切换就覆盖
- `vision` / `llm_pool` 需要 `ASTRBOT_CONFIG` 环境变量，没有会启动即退出
- 看门狗的判据必须「句柄优先」，端口探测不可靠（vision/llm_pool 启动慢）
