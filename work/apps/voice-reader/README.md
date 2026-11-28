# 语音增强

Hana v2 扩展应用，基于 Kelivo 的语音服务源码迁移并适配。当前版本 **0.0.1**。

它做四件事：

1. 在 AI 回复的操作行加朗读按钮，点一下按朗读策略读正文。
2. 在 Hana 原生设置里管理 TTS 方案（协议 + 地址 + 模型 + 音色 + 密钥 + 自定义名称）。
3. 在同一个「语音朗读」供应商下管理 ASR 方案：云端、设备端、本地模型、现成服务。
4. 提供朗读策略、情绪增强、缓存治理和宿主补丁管理。

App id 和供应商 id 仍保持 `voice-reader`，避免打断已安装数据与宿主模型注册；界面名称已改为「语音增强」。

## 设置页

顶部四个分段标签：

- **朗读**：自动朗读、切换会话停止、全局语速、单段字数、朗读范围、策略高级项、情绪增强、策略预览。
- **识别**：云端 / 设备端 / 本地模型 / 现成服务。
- **服务**：TTS 方案列表与添加/编辑抽屉。
- **维护**：缓存统计与清理、宿主补丁、诊断日志。

只有用户添加的方案才会登记到 Hana 模型列表。TTS 方案会出现在「语音合成」；ASR 方案会出现在「语音识别」。

## 朗读策略

入口统一走 `voice/speech-text.js`：

```text
DOM/宿主正文
  -> 去 mood/thinking/tool/操作行
  -> 朗读范围选择
  -> Markdown/代码/表格/链接/emoji 清理
  -> 数字、日期、单位、技术串规范化
  -> 技术串代词化（提交号/编号/路径/一段数据）
  -> 首段短、后续 80~140 字分段
  -> 情绪与重音标注
  -> 每段合成，前端预取 3 段并顺序播放
```

默认行为：

- 代码块读「一段代码」，表格读摘要，URL/邮箱读「链接」「邮箱地址」。
- Git SHA 读「提交号」，UUID 读「编号」，长标识读「一段标识」。
- 加粗内容会生成重读提示；支持 instruction 的协议会收到表演指令。
- 不朗读 `<mood>`、思考、工具调用、操作行、时间戳、按钮文案。

设置页可切换「代词化 / 保留原文 / 跳过」、代码策略、URL/emoji、数字读法、停顿和加粗强度。

## 情绪增强

- 场景：闲聊、工作、长程项目、备考、中性；自动判断。
- 情绪：neutral / warm / cheerful / serious / concerned / curious / calm。
- 强度 0~2；代码、表格、步骤段强制 calm；每轮最多两个强情绪段。
- 只对原生支持 style/emotion 的协议生效：
  - instruction：OpenAI Realtime、MiMo、Step 2.5；
  - emotion 参数：MiniMax；
  - SSML：Azure；
  - 其它协议只做标点、停顿与本地变速，不发送假参数。

情绪增强默认开启、强度温和，可随时关闭；关闭后不发送任何 instruction/emotion。

## 缓存

- 目录：`<dataDir>/cache/<hash 前两位>/<hash>.<ext>`。
- Key 包含协议、地址、模型、音色、语速、格式、语言、情绪、音高、音量、指令、策略版本与文本。
- 默认 200MB / 7 天 / 2000 条，启动后与每日自动清理；设置页可立即清理或清空。
- 内存层用 Promise 做在途去重；磁盘写入先写临时文件再 rename。
- 读取命中会更新 mtime，作为 LRU 依据；支持实际格式与请求格式不一致的旧条目。

## 语音识别

宿主按 `model.protocolId` 找适配器。Hana 1.5.118 的识别服务默认只内置四种协议，App 通过 `registerAdapter` 注册的函数也不会跨进程传到宿主。扩展用一份可逆的「识别适配器桥」补丁解决这个问题：

```text
Hana
  -> 语音朗读 / 用户方案名
  -> voice-reader-asr（宿主侧轻量代理）
  -> 扩展的 /asr/host-transcribe 异步任务
  -> 用户配置的云端、设备端或本地模型
```

桥接补丁可在「设置 → 语音增强 → 维护 → 宿主补丁」安装或还原，安装后需要重启 Hana。没有安装补丁时，扩展自己的方案不会出现在 Hana 的识别列表。桥接只负责把音频引用交给扩展；地址、模型、密钥和转写逻辑都由扩展管理，因此同一供应商下可以放多家云端、豆包输入法和本地模型。

已实现的识别协议：

| 协议 | 端点 |
| --- | --- |
| OpenAI Whisper / GPT-4o | `/audio/transcriptions` |
| Groq | OpenAI 兼容 `/audio/transcriptions` |
| Mistral | OpenAI 兼容 `/audio/transcriptions` |
| DeepSeek | `/v1/tools/asr` |
| ElevenLabs | `/speech-to-text` |
| DashScope Qwen ASR | `/chat/completions` + `asr_options` |
| Qwen Audio | `multimodal-generation` |
| MiMo | `/chat/completions` + `input_audio` |
| Step | `/v1/audio/asr/sse` |
| 火山 BigASR | `/api/v3/auc/bigmodel/recognize/flash` |

所有启用方案都会出现在 Hana 的语音识别模型列表；方案名就是模型名，便于在 Hana 的默认模型下拉框里辨认。转写在扩展的异步任务中执行，长录音不会撞上 Hana 单次路由 30 秒上限。

### 设备端与本地模型

- **系统**：当前宿主/平台没有稳定的文件转写接口，设置页会明确显示「不可用」，不放假按钮。
- **本地模型**：使用纯 WASM 的 `sherpa-onnx` 运行时，不依赖各平台原生 addon。下载按 16MiB Range 分块，绕开 Hana App 网络层 32MiB 单次响应上限；识别在独立启动器里运行，避免继承 Hana 的 `--permission` 沙箱（sherpa WASM 初始化需要 `process.binding`）。已在 Windows 上用 Paraformer 官方测试音频跑通「Hana 识别服务 → 适配器桥 → 本地模型」完整链路。支持：
  - Paraformer 中文小模型（约 78MB）
  - SenseVoice int8 多语（约 166MB）
  - Zipformer 中英 Mobile（约 347MB）
- 模型从官方 `k2-fsa/sherpa-onnx` Release 下载，先写 `.part`、解压、校验必需文件、原子安装。
- 识别在独立 Node 子进程执行，避免阻塞 App 主进程。

### 豆包输入法

「现成服务」分组复用 `http://127.0.0.1:41999` 的语音输入扩展服务，不需要密钥。扩展向该服务发送 BigASR 兼容的 JSON/Base64 请求，安装识别适配器桥后会出现在 Hana 的识别列表；服务未启动时提示检查「语音输入」扩展。它也是未来合并语音输入与朗读的衔接点。

## 宿主补丁

所有改变 Hana 原有界面的代码只在 `patch/`：

- 喇叭图标：注入渲染器脚本，替换消息操作行图标。
- 媒体 CSP：允许 `data:`/`blob:` 音频。
- 自动播放策略：修改 `app.asar` 的 `autoplayPolicy`。
- 识别适配器桥：在服务端 bundle 转发识别适配器，并提供宿主侧代理，把音频交给扩展异步转写。

设置页「维护」里可一键安装/还原。补丁会因 Hana 升级失效，升级后需重新安装。自动播放补丁目前只在能找到 Hana `app.asar` 的平台可用；找不到时显示不可用，不误报。

## 目录

```text
voice-reader/
├── index.js                入口：媒体适配器、能力源、朗读工具、设置/缓存/ASR 路由
├── manifest.json           network 白名单、capabilities、contributes
├── patch/                  喇叭图标、CSP、自动播放补丁
├── voice/
│   ├── speech-text.js      朗读策略：清洗、代词化、数字、分段、情绪标注
│   ├── emotion.js          场景/情绪分类、表演指令、供应商能力映射
│   ├── text.js             Kelivo 选区与 Markdown 兼容层
│   ├── sentence.js         分句器
│   ├── cache.js            内存/磁盘缓存、统计、清理
│   ├── audio.js            PCM/WAV、SSE、hex
│   ├── time-stretch.js     WAV WSOLA 变速
│   ├── tts-catalog.js      TTS 协议模板
│   ├── tts-adapters.js     14 家 TTS 协议实现
│   ├── tts/voice-listing.js 音色清单
│   ├── asr/adapters.js     ASR 协议分发
│   ├── asr/audio-file.js   WAV 解析/重采样
│   ├── asr/models.js       WASM 运行时与模型下载
│   ├── asr/local.js        本地识别子进程
│   └── asr/local-worker.cjs
├── ui/                     设置页
├── tests/                  node:test 单元测试
└── docs/                   调研与实施方案
```

## 测试

```powershell
node --test tests/*.test.mjs
node --check index.js
node --input-type=module -e "await import('./index.js')"
```

当前覆盖：朗读策略、情绪、缓存、配置迁移、ASR 请求体/端点/错误脱敏。

## 已知边界

- 单条回复合成结果上限 8MB；超长回复靠分段播放而不是一次性合成。
- Fish Audio 的 `reference_id` 是账号私有音色，没有公开清单，需要手填。
- OpenAI Realtime ASR 标记为实验，文件转写请使用 Whisper/GPT-4o 方案。
- 本地模型只接受 PCM16 WAV 输入；非 WAV 容器需要先转换。
- 系统语音识别在 Windows 上的 `System.Speech` 中文听写不可用，因此不提供假入口；本地模型是设备端主路径。
- 宿主补丁（喇叭图标、CSP、自动播放、识别适配器桥）与本地模型链路目前只在 Windows 实测；macOS/Linux 的路径探测与补丁锚点未验证，设置页会按平台状态显示，但不要当成已支持。
- OpenAI Realtime 的实时识别入口尚未接通；预设只保留配置，文件转写请用 Whisper/GPT-4o 等方案。
