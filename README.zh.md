# T3 收件箱 Plus

[English](README.md) · **简体中文** · [下载 v0.3.0](https://github.com/Mengzeovo/dsh-t3-inbox/releases/download/v0.3.0/dsh-t3-inbox-plus-0.3.0.tgz) · [MIT](LICENSE)

**这是 [Mengzeovo](https://github.com/Mengzeovo) 独立维护的二次开发版**，原作为 [tungloong/dsh-t3-inbox](https://github.com/tungloong/dsh-t3-inbox)。Plus 保留原版 T3 风格的会话收件箱，支持直接在侧栏创建、命名、搜索和编辑多文件夹项目，也[减少了启动和刷新时的重复读写](#性能优化)。

## 把多个文件夹放进同一个项目

例如，前端在 `web`、后端在 `api`、文档在 `docs`。可以把它们放进一个叫「商城」的项目，切换会话时只用筛选一次，不必维护三个项目。

1. 在收件箱中点 **添加项目 → 新建项目**。可以先输入「商城」，也可以留空。
2. 点 **添加文件夹**，依次选择 `web`、`api` 和 `docs`。选择时只是草稿，取消不会创建项目。
3. 第一个文件夹是主目录。想改用后端，点 `api` 旁的 **设为主目录**。留空时名称预览随之变成 `api`；手填的「商城」不会被覆盖。
4. 点 **创建项目**。筛选列表、设置和新建会话菜单都能显示文件夹数量；搜索附加目录也能找到项目。

**编辑已有项目：** 点 **添加项目 → 已有项目**，或在项目筛选器、收件箱设置里点 **编辑项目**，通过 DSH 原生窗口调整目录。若新建时主目录已被占用，Plus 不会用新草稿覆盖已有项目的名称或目录。

名称和目录由 DSH 分步保存。若提示「项目已创建」但某一步未保存，请编辑该项目核对，不要重复新建。可用操作取决于当前连接的创建、改名及目录编辑权限。

## 性能优化

- **冷启动只读一遍日志。** Plus 在后台加载收件箱。对于尚未加载的会话，每次构建列表只需读一遍受支持的本地日志，就能提取标题、进度和子任务关系。日志格式不兼容时，Plus 改用 DSH 接口。
- **减少重复读写。** 刷新列表时，Plus 会复用未变化的空闲会话状态和子任务列表。重启 DSH 后，如果会话成员的状态没变，Plus 就不必重新写入对应的收件箱记录。
- **只刷新受影响的卡片。** 列表就绪后，Plus 会合并已知会话连续发来的状态通知，多个会话同时变化时批量更新。在[回归测试](https://github.com/Mengzeovo/dsh-t3-inbox/blob/v0.3.0/test/service.test.js#L1050-L1064)中，一轮结束时的三条通知只触发一次卡片刷新，没有重新扫描会话列表。
- **多会话并行读取。** 构建完整列表时，主会话和子会话合计最多同时读取 8 个，原版 v0.2.7 的上限为 2。

[规模测试](https://github.com/Mengzeovo/dsh-t3-inbox/blob/v0.3.0/test/scale.test.js#L40-L94)分别覆盖 1,000 个主会话、包含 200 个成员的单棵会话树，以及 8 个主会话共 48 个成员。测试验证成员完整性和并发上限，不衡量加载速度。

## 安装与切换

- 公开发行包：`dsh-t3-inbox-plus`，适用于 DSH `^0.4.0-rc.1`（在 `0.4.0-rc.1` 验证）。无需 API 密钥或额外构建。
- 已安装原版或早期本地版？**请先停用它，再启用 Plus**。两者都会接管侧栏。Plus 的收尾、暂缓、排序和外观偏好单独保存，不会自动导入原版的这些记录。项目和会话仍由同一 DSH 配置管理。
- 以下命令安装固定版本的 GitHub Release，适用于桌面端。Web 配置请将 `desktop` 改成 `web`，或替换为实际配置名称。

```sh
dsh plugin --profile desktop add https://github.com/Mengzeovo/dsh-t3-inbox/releases/download/v0.3.0/dsh-t3-inbox-plus-0.3.0.tgz
```

在「插件」页确认启用 **T3 收件箱 Plus**，按宿主提示重新加载。通过 DSH Market 安装时，请核对仓库为 **[Mengzeovo/dsh-t3-inbox](https://github.com/Mengzeovo/dsh-t3-inbox)**。`dsh plugin add dsh-t3-inbox` 指向原版，不会安装 Plus。

只想换回原生侧栏？在 **设置 → 收件箱 → 侧栏视图** 选择 **工作区视图**。换回原版插件时，先停用 Plus。切换视图不会撤销已经保存的项目或会话变更。

## 收件箱怎么用

- **原版提供的工作流：** 置顶、收件箱、运行中、已暂缓、已收尾分区，把等待批准或输入的会话和正在执行的会话分开。卡片可显示项目、分支和工作树；支持批量扫选、拖拽排序、暂缓提醒和撤销。
- **Plus 中的其他操作：** 在 DSH 0.4 中流式搜索会话正文；从底栏打开「归档已收尾会话」，核对勾选后再确认。**收尾只是整理列表，归档则会调用 DSH 的归档功能。**

以下是 [原项目](https://github.com/tungloong/dsh-t3-inbox) 的收件箱基础布局，用于说明继承的工作流，不是 Plus 新建项目弹窗的截图。

![原版浅色与深色收件箱对比](https://raw.githubusercontent.com/Mengzeovo/dsh-t3-inbox/v0.3.0/docs/images/sidebar-light-dark.zh.png)

## 快捷键速查

| 功能 | macOS | Windows / Linux | 说明 |
| --- | --- | --- | --- |
| 上一个 / 下一个会话 | `⌘⇧[` / `⌘⇧]` | `Ctrl+Shift+[` / `Ctrl+Shift+]` | 按侧栏可见顺序切换 |
| 收尾 / 取消收尾当前会话 | `⌘⇧S` | `Ctrl+Shift+S` | 作用于当前打开会话 |
| 置顶 / 取消置顶当前会话 | `⌘⇧P` | `Ctrl+Shift+P` | 置顶会同步更新有序列表 |
| 快速跳转前 1–9 个会话 | `⌘1` – `⌘9` | `Ctrl+1` – `Ctrl+9` | 桌面端；长按 `⌘`/`Ctrl` 200ms 显示角标 |
| 撤销最近操作（5 秒内） | `⌘Z` | `Ctrl+Z` | 支持撤销收尾、暂缓及直接取消置顶 |
| 内联重命名会话标题 | `F2` / 双击 | `F2` / 双击 | `Enter` 保存，`Esc` 取消 |
| 多选会话 / 多选项目筛选 | `⌘+Click` / `⇧+Click` | `Ctrl+Click` / `Shift+Click` | 配合批量右键菜单使用 |
| 键盘遍历与关闭弹层 | `↑` `↓` `←` `→` `Esc` | `↑` `↓` `←` `→` `Esc` | 覆盖列表、搜索、项目筛选与暂缓菜单 |

## 设置项说明（`设置 → 收件箱`）

点击收件箱视图左下角的齿轮图标打开 **设置**，选择左侧 **收件箱**：

- **侧栏视图**：随时切换 **收件箱视图（Inbox View）** 或宿主原生 **工作区视图（Workspaces View）**。
- **外观与布局**（在收件箱视图下显示）：
  - **背景**：可选 `自动（默认）`（原生 DSH 主题下采用 T3 `#fafafa` / `#000000` 配色，检测到第三方皮肤插件时自动跟随宿主）、`T3 配色`、`跟随 DSH 主题` 或 `自定义颜色` 浅深双色。
  - **全局面板**：可选 `底栏（默认）`（置入左下角设置旁，最多平铺 3 个并折叠多余面板）、`顶部` 或 `隐藏`。插件市场（`dsh-market`）和宿主底栏操作（如 DSH Mobile 的「移动访问」）固定收在底栏「…」更多菜单里。
- **收件箱行为**（在收件箱视图下显示）：
  - **运行中分组**：开启后将运行中/等待中会话收起到「运行中」分组，完成后自动返回收件箱并显示未读 `完成`。
  - **暂缓快捷选项**：编辑最多 8 个快捷选项并实时预览下次唤醒时刻，支持一键重置默认。
  - **时间格式**：控制暂缓菜单中唤醒时间的显示制式（`系统默认` / `12 小时制` / `24 小时制`）。

## 数据与权限

- 在本机读取会话状态、子任务、项目目录和 Git 分支信息。冷启动会读取 DSH 的本地会话日志以恢复状态；格式不兼容时回到宿主接口。正文搜索使用 DSH 的搜索服务。
- 收件箱记录与暂缓预设保存在宿主存储域；界面偏好保存在浏览器本地存储。重命名、置顶、归档、创建或编辑项目、移除工作区等操作会通过 DSH 修改实际数据。
- 若检测到 Soma 或旧版 Superagent 面板，侧栏可轮询同源工作台接口显示角标。插件本身不需要第三方账号，也不向独立分析服务上报会话。

## 开发与验证

建议使用 Node.js 24。安装依赖不需要访问个人 DSH 配置，也不依赖本地上游副本。

```sh
git clone https://github.com/Mengzeovo/dsh-t3-inbox.git
cd dsh-t3-inbox
npm ci --ignore-scripts
npm run check
npm test
npm pack --ignore-scripts
```

`index.js` 管理宿主状态和会话投影；`client.js` 提供侧栏、搜索、设置及项目表单；`typert.js` 定义通信契约。`lib/` 包含状态模型、冷日志读取、Git 信息和暂缓逻辑。`test/` 覆盖协议、界面交互、工作区、持久化和并发。

## 来源与许可

感谢 [tungloong](https://github.com/tungloong) 开发 [T3 Inbox](https://github.com/tungloong/dsh-t3-inbox)。原始代码与示例图片来自该项目；本仓库保留原项目历史、版权声明与 [MIT 许可证](LICENSE)。Plus 的版本号和发布由 [Mengzeovo](https://github.com/Mengzeovo/dsh-t3-inbox/releases) 独立维护，不代表上游发版。

侧栏交互灵感来自 [T3 Code](https://github.com/pingdotgg/t3code)。本项目是面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的独立社区插件，与 DeepSeek、Ping Labs 均无隶属关系。
