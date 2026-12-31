# CAM Peach · 连续生图增强版

[English](#english) · [上游项目 / Upstream](https://github.com/chipfighter/context-attachment-manager)

连续做十版图标时，通常只需要原稿和最近几版。Peach 让你固定原稿，按需保留最近一至两张符合条件的结果，在完整请求重发时用编号替代更早的可恢复图片。聊天记录和原图仍在本机。

### 重复上传与流量提醒

长时间生图经由 wait 返回时，核对保存的调用参数、生成提示和原图可恢复性后，按直接返回的生成图处理。后续请求仍可能携带最新结果，例如等待下一张或打包时。

流量提醒不要求暂停。单连接累计字节可以来自很多次正常请求。以本地代理日志中的 uploadWrittenBytes 核对 HTTP 实际写入量，结合 generatedPolicy、generatedGate、previewsSent、retiredRecalls 区分策略版本、生成图处理、缩略预览和已取回的副本。日志不代表模型理解质量。

- 完整回放超过生成图预算时，连续生成且中间有助手回复可保留最近一张。并行或检测到对比需求时沿用最近两张的保护。固定图仍受保护。
- HTTP 中，已取回的旧参考图超过预算，在两次分开生成后，或查看生成结果并完成文字工具调用后，可折叠为可取回的编号。保留新增结果。
- 大图首次按原分辨率处理。后续 HTTP 回放中，助手已有回复和工具结果后，部分风格参考组（3–16 张，合计至少 12 MB Base64）可用最长边 896 像素预览，单张剪贴板截图（至少 3 MB Base64）可用 1440 像素预览。只处理可核验的 PNG。预览可能损失细节，需要原分辨率时在请求中写 CAM_KEEP_ALL 或固定所需附件。此标记不关闭更早的历史管理逻辑。
- 原图保留在本地。仅换文件可能仍使用旧进程，请用正常安装升级流程，检查运行日志中是否出现 sequential-v5。服务器限制仍然适用。

| 功能 | 上游 PR 提案 | Peach 增强版 |
| --- | --- | --- |
| 同轮精简 | 自愿开启 | 默认超过 6 MB 触发，目标约 4 MB |
| 固定图、近期结果、历史取回 | 支持 | 支持 |
| 跨客户端交接 | 保持上游设置 | 本地安装命令执行时全局关闭，已有交接索引会被清空 |
| 上传提醒和图片预检 | 不包含 | 两个独立可选脚本 |

**安装** 请使用本分支的本地源码，Node 24+ 和 Codex CLI。先退出使用该代理的客户端。请注意，安装会修改 Codex 配置；代理可接触授权头和请求内容。关闭交接不撤销已有项目授权。不要启用请求转储。

```sh
git clone --branch peach --single-branch https://github.com/PeachSu-34/context-attachment-manager.git cam-peach
cd cam-peach
node plugin/src/cam.ts install
node plugin/src/cam.ts status
```

确认 handoffEnabled 为 false、sameAsInstalled 为 true 后重启 Codex。旧聊天需检查面板中的 Auto-select。卸载用 `node plugin/src/cam.ts uninstall`。每次使用此安装命令都会关闭交接。上游安装命令可能覆盖本分支。

**测试** Windows 本机回环测试自动生成十张不同的 PNG，固定第一张。请求体从 8,625,647 降到 3,455,005 字节，十张原图均逐字节取回。这是合成样本的请求大小，实际流量取决于压缩、重连和图片。完整回放之外的增量请求、无法核验的结果或很大的固定图可能超出预算。

**可选工具** Python 3.11+。在 Codex 会话中运行 `python extras/imagebudget.py`，估算达到 12 MB 时输出 ADVISORY，可继续逐张处理。它不阻断请求。Windows 上使用 Clash Verge Rev 时可手动运行 `pythonw extras/upload_meter.pyw`。单连接首次超过 20 MB 或总上行超过 1 MB/s 持续约 6 秒会提示。只记录本地汇总数值和错误类型，不绑定具体会话，可能漏计短连接或计入其他 Node 程序。创建 extras/stop.flag 即可停止，重新运行前移除此文件。

## 0.22.5-4 · 大图精修不中途等确认

例如三张参考图合计 13 MB，预检会提示 ADVISORY。按本地路径逐张精修即可，无需为了清空计数回复“继续”。需要同时对比时保留必要视角。CAM 在完整重发时自动精简可核验、可取回的旧预览，混合多图输出仍保留。预检只读本地记录，估算值不代表实际上传量。

**已有用户升级** 若复制过脚本，请用新版 `extras/imagebudget.py` 替换自己的副本。把自定义规则中“TEXT_ONLY 时停传”改为“ADVISORY 时复用路径，按需逐张继续”。将个人流量规则设为仅提醒并自动减量，继续工作。监测器也需单独更新。仅更新插件不会改写个人规则。此版本不自动发送消息，也无法解除服务端限制。

## English

### Replay and traffic alerts

Long-running generations returned through wait qualify for the same replay policy after matching the recorded call arguments, saved-image hint and recoverable original. Follow-up requests can still carry the latest image while waiting or packaging.

Traffic alerts are advisory. A connection can carry many requests. Check HTTP uploadWrittenBytes and the local generatedPolicy (sequential-v5), generatedGate, previewsSent and retiredRecalls fields after upgrading. Running processes can keep older code cached.

Sequential generations separated by an assistant message can keep one recent result above budget. Comparison and grouped generations keep the previous two-result protection. Large recoverable recalls may fold after separate generations or a reviewed result followed by text-only tool work. First views keep full resolution. Later HTTP replays may use PNG previews for eligible style boards (3–16 images, 12 MB base64, 896 px) or a clipboard screenshot (3 MB base64, 1440 px). Previews may lose fine detail. Pin critical references or include CAM_KEEP_ALL to skip these preview reductions. Local originals remain intact.


**0.22.5-4** At 12 MB the optional preflight now reports ADVISORY. Continue one image at a time using local paths. Keep all views needed for comparisons. CAM still trims eligible previews on full replay. Estimates do not measure uploads. Replace any copied script and replace old pause rules with advisory alerts. No automatic chat messages or server limit changes.


Pin the original, compare recent variants and keep old drafts available without resending all of them. The proposed upstream patch is opt-in. Peach enables it by default, adds optional Windows traffic alerts and a Python preflight check, and turns off global handoff on each local install. This clears handoff indexes, not existing project grants. Original images and chat records stay intact.

Use the commands above with Node 24+ and Codex CLI after closing clients. The local proxy sees request bodies and authorization headers. Installation changes Codex settings. Check handoffEnabled=false and sameAsInstalled=true, then restart Codex. Check Auto-select in older chats. Run `node plugin/src/cam.ts uninstall` to uninstall.

Set CAM_GENERATED_BUDGET_MB in the engine environment (0 disables). Above 6 decimal MB of eligible base64, full replays aim for 4 MB while preserving pins and one or two recent eligible results. This is a soft target. Ten synthetic images shrank from 8,625,647 to 3,455,005 request bytes on Windows loopback, with all originals recoverable. This is not a network savings guarantee.

Optional Python 3.11+ scripts are manual. Run `python extras/imagebudget.py` inside a Codex session for a 12 MB advisory check. Windows users with Clash Verge Rev can run `pythonw extras/upload_meter.pyw` for Chinese alerts at 20 MB per connection or over 1 MB/s sustained for six seconds. Local aggregate logs cannot attribute traffic to chats. Create extras/stop.flag to stop and remove it before restarting. Neither script blocks traffic.

## 连续生图 · 包装函数支持 / Keep generating through helper calls

画一组七张图时，常把提示词和生图操作封装成 draw()。旧版只检查每次调用的代码里是否直接写了生图函数，容易漏掉后续作品。Peach 现在核对保存提示、历史记录和图片内容，确认原图能取回后，才在完整重发时用编号替代较早的作品。无需改写已有的绘图函数。

- 保留最近一至两张符合条件的结果与固定参考图，方便接着改图或对比。跳过多图混合输出、截图和异常结果。
- 支持桌面端代建的独立会话，不扩大跨客户端交接权限。
- 可选预检脚本在估算达到 12 MB时最多等待一秒，读取本地代理刚写入的精简报告，不为检查而重发。没有可信报告时采用本地记录估算，仍只提示。

| 合成测试 / Synthetic replay | 第 4 张 / 4th | 第 5 张 / 5th | 第 6 张 / 6th | 第 7 张 / 7th |
| --- | ---: | ---: | ---: | ---: |
| 输入 / Input MB | 14.30 | 17.87 | 21.45 | 25.02 |
| 处理后 / Output MB | 7.15 | 7.15 | 7.15 | 7.15 |

With seven generated variants, you can keep using a helper such as draw() without spelling out the generator in every call. Peach checks saved output evidence and recoverability on full replays. It keeps pins and one or two recent eligible results, including in standalone Desktop-created chats. The optional preflight waits up to one second for local rewrite evidence before printing its advisory.

Windows loopback, seven synthetic PNGs, all seven retrieved byte for byte. The seventh replay was about 71% smaller. These are serialized request sizes, not measured internet usage. Very large recent images, pins or unverified outputs can still exceed the soft budget. No guarantee of uninterrupted generation.

以上为 Windows 本机回环测试，七张合成图全部逐字节取回，第七次回放的请求体缩小约 71%。数据不代表实际网络节省量。近期图片过大、固定项较多或结果无法核验时仍可能触发保护。

## 建模截图与参考图 · Preview budget

连续走查建筑时，保留当前用户上传的参考角度。对符合条件的单图工具输出（view_image、浏览器截图），完整回放时优先保留固定项、当前点名的文件名或 IMG 编号、最近两张。较早的字节相同副本可由编号替代。总量超过 6 MB 后，优先精简最早且能验证取回的预览，目标 4 MB。需要同时看多角度时请在提问中写“对比全部”或 CAM_KEEP_ALL，跳过本次新增的预览精简。这个选项不改变上游已有的跨轮自动选择。

在 Codex 会话内运行 `node extras/scene-index.mjs "building name"`（相对仓库根目录）按文件名、CAM 已有笔记或编号查找当前会话的原图。结果只给出至多 20 个可读的不同图片编号及尺寸。用 CAM 的 cam_view_image 取回所需编号。没有标签时不会猜测建筑；可用编号或提前固定。它不扫描其他会话，不向外发送图片。模型取回图片用于推理仍会产生上传。

Set CAM_PREVIEW_BUDGET_MB in the engine environment (default 6, zero disables the new rules). On full replays in automatic mode, the new rules target individual verified tool previews and exact duplicates. They leave user uploads alone. Pin important references, name a file or IMG ID, or write CAM_KEEP_ALL for a multi-angle comparison. Current uploads, pins and large recent views can exceed the soft budget. The local search command above matches filenames, existing CAM notes and IDs within the current session. It prints IDs and dimensions, never image bytes. Request originals through cam_view_image when needed.

The public regression uses only generated PNGs. Run `node --test spike/src/preview-budget.test.ts`. Lossless retrieval preserves source pixels. Fewer simultaneous views may still affect model interpretation; compare all required angles explicitly.
