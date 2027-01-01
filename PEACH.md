# CAM Peach · 连续生图增强版

[English](#english) · [上游项目 / Upstream](https://github.com/chipfighter/context-attachment-manager)

## V9 解决了什么问题？

连续画七张不同主题的图时，画到第七张，客户端仍可能把前几张重新发一遍。即使没有再次选图，上传量也会越积越多。另一个常见情况是先重绘一张参考图，再画几张新图。重绘已经完成，那张参考图的预览却还跟着每次请求一起上传。

V9 在本机检查这次请求还需要哪些图片。

- **连续出图**　即使两次绘图之间没有文字回复，CAM 也会检查本地记录。对明确要求不同主题的任务，如果上一张已经返回，下一次绘图才开始，符合条件的旧图可以换成编号。并行生成的图片不会仅凭先后顺序被当成已看过。
- **重绘后继续画新图**　首次看图保留原图。单张参考图的独立重绘完成后，如果助手已确认完成，且原图可以按编号取回，后续请求可以省去这张预览。需要保持画风、对照细节或固定参考图时，仍会保留必要图片。
- **很长的图片会话**　过去可能还没开始精简就报 413（请求过大）。现在边读边核对本地历史，只有实际省去、能核验的旧图才能抵扣大小。默认主会话的 HTTP 请求最多可额外读取 8 GiB 这类历史，精简后的上限仍为 256 MiB。用户手动设置的上限继续生效，服务端仍有自己的限制。

**怎样判断有无异常？** 如果你让助手重新看旧图、比较眼睛和嘴形，或者用原图做局部修改，同一张图可能需要再发。只有确认图片已不再需要，却仍随请求反复上传，才算多余。流量提醒不会暂停任务或断开连接。

## 我们怎么验证

我们先按任务核对了真实请求，逐次检查发送了哪些图。七张任务里有三次响应提前结束，但请求已经发完，所以这些字节也算在总量里。随后在本机按原顺序重建每次对话请求，用修改前后的代码分别处理并压缩，检查首次看图和最新成图的内容是否保持一致。回放没有把用户图片再次发往云端。

| 任务 | 旧版实际整轮上行 | 本地回放的对话请求合计（改动前 → V9） | 回放减少 |
| --- | ---: | ---: | ---: |
| 八张，含独立重绘和两次局部修图 | 60.33 MB | 44.28 → 29.67 MB | 14.61 MB（33%） |
| 七张不同主题，含一次局部修图 | 41.36 MB | 28.97 → 21.72 MB | 7.25 MB（25%） |

**两组数字的范围不同。** 整轮上行包括绘图、修图和对话。回放只比较该轮对话请求，未带入全部跨轮历史。两组样本都参与了规则调整，不能据此承诺线上整轮也节省同样比例。V9 尚未完成连续三轮真实任务验收，画质还需结合实际交付确认。

- **155 项自动测试通过。** 覆盖并行生成、明确要求对比、固定图片、追加新图、原图无法取回、请求过大和连接中断等情况。
- **长会话压力测试。** 用 1,000 张合成 PNG 模拟长记录，解压后的请求约 1.48 GB，精简并重新压缩后约 11.12 MB。保留了最近 10 张，核对了最新图内容。这项测试只验证本地处理能力。
- **已知限制。** 客户端提前关闭响应的原因仍未确定。桌面端能否稳定复用服务端已有上下文也有待验证。

<details>
<summary>在仓库根目录复跑这 155 项测试（Node.js 26）</summary>

```sh
node --test --test-concurrency=1 spike/src/codex-redraw.test.ts spike/src/codex-ingress.test.ts spike/src/codex-large-images.test.ts spike/src/codex-ws-input.test.ts spike/src/codex-ws.test.ts spike/src/codex-tight-ingress.test.ts spike/src/codex-generated.test.ts spike/src/proxy-http.test.ts
```

测试使用合成素材和本机回环地址。上表的私人任务回放及千图压力测试单独进行，不包含在这条命令中。

</details>

### 重复上传与流量提醒

长时间生图经由 wait 返回时，核对保存的调用参数、生成提示和原图可恢复性后，按直接返回的生成图处理。后续请求仍可能携带最新结果，例如等待下一张或打包时。

流量提醒不要求暂停。单连接累计字节可以来自很多次正常请求。以本地代理日志中的 uploadWrittenBytes 核对 HTTP 实际写入量，结合 generatedPolicy、generatedGate、previewsSent、retiredRecalls、retiredUploads 区分策略版本、生成图处理、缩略预览、已取回的副本和已省去的上传图。日志不代表模型理解质量。

- 完整回放超过生成图预算时，连续生成且中间有助手回复可保留最近一张。并行或检测到对比需求时沿用最近两张的保护。固定图仍受保护。
- HTTP 中，已取回的旧参考图超过预算，在两次分开生成后，或查看生成结果并完成文字工具调用后，可折叠为可取回的编号。保留新增结果。
- 大图首次按原分辨率处理。后续 HTTP 回放中，助手已有回复和工具结果后，符合条件的附件合计达到 3 MB Base64 后可改用预览。最长边通常为 1152 像素，达到 12 MB 时为 896 像素，达到 32 MB 时为 768 像素，单张剪贴板截图为 1440 像素。只处理可核验的 PNG。预览可能损失细节，需要原分辨率时在请求中写 CAM_KEEP_ALL 或固定所需附件。此标记不关闭更早的历史管理逻辑。
- 原图保留在本地。仅换文件可能仍使用旧进程，请用正常安装升级流程，检查运行日志中是否出现 sequential-v9。服务器限制仍然适用。

| 功能 | 上游 PR 提案 | Peach 增强版 |
| --- | --- | --- |
| 同轮精简 | 自愿开启 | 默认预算 6 MB，部分已确认的旧图可提前省去 |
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

### What changed in V9

When you draw several unrelated scenes, older pictures can keep traveling with every new request. V9 checks local records to tell sequential work from parallel results, even without a message between calls. Once a separate redraw is confirmed complete, eligible requests can also drop its repeated preview if the original can be retrieved. Comparisons, pinned references and requests to revisit an image can still require repeat uploads.

Long histories can now be trimmed before the local proxy rejects a large request. The default primary HTTP path allows up to 8 GiB of additional verified history, with a 256 MiB final limit. Explicit limits still apply.

We traced two real tasks, then replayed their conversation requests locally. Compressed request totals fell from 44.28 to 29.67 MB for eight images and from 28.97 to 21.72 MB for seven. Both examples informed development. The comparison excludes image generation and editing calls and some older history. The percentages apply only to these replays. All 155 automated tests passed. Three consecutive live runs and reliable server-side context reuse remain unverified.

### Replay and traffic alerts

Long-running generations returned through wait qualify for the same replay policy after matching the recorded call arguments, saved-image hint and recoverable original. Follow-up requests can still carry the latest image while waiting or packaging.

Traffic alerts are advisory. A connection can carry many requests. Check HTTP uploadWrittenBytes and the local generatedPolicy (sequential-v9), generatedGate, previewsSent and retiredRecalls fields after upgrading. Running processes can keep older code cached.

Sequential generations separated by an assistant message can keep one recent result above budget. Comparison and grouped generations keep the previous two-result protection. Large recoverable recalls may fold after separate generations or a reviewed result followed by text-only tool work. First views keep full resolution. Later HTTP replays may use PNG previews for eligible uploads (3 MB base64, 1152 px, reduced to 896 px at 12 MB and 768 px at 32 MB) or a single clipboard screenshot (3 MB base64, 1440 px). Previews may lose fine detail. Pin critical references or include CAM_KEEP_ALL to skip these preview reductions. Local originals remain intact.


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
