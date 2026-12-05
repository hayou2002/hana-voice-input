# 语音输入 · Hana v2 App

![语音输入](assets/readme/hero.svg)

Hana v2 扩展应用：只负责语音转文字，不含语音朗读或语音合成。

它复用 Hana 主聊天和 `Alt+Space` 快速聊天的原生话筒位置，把识别结果写入当前输入框，不自动发送。
管理界面是一张独立卡片，默认钉在画布上，不占用 Hana 设置页。

## 功能

- **豆包输入法**：免费流式识别，边说边出字（本地服务 41999，WebSocket `/stream`）。
- **Hana 原生流式模型**：Provider 里额外提供 `豆包输入法（免费流式）`，
  `protocolId` 为 `openai-realtime-transcription`；可在 Hana 的
  「流式语音识别」列表里选择。
- **云端方案**：OpenAI Whisper / GPT-4o Transcribe / Realtime、DeepSeek、Groq、Mistral、
  ElevenLabs、DashScope、Qwen Audio、火山引擎、MiMo、Step，各走各的协议。
- **本地模型**：Paraformer 中文小模型、SenseVoice int8 多语、Zipformer 中英 Mobile，
  从 sherpa-onnx 官方 Release 下载，识别在独立子进程里跑。
- **快捷键**：主聊天或快速聊天内 `Ctrl+Shift+M` 开始/停止录音。

## 工作方式

```
Hana 话筒
  ├─ 豆包方案 → 本地服务 41999 的 /stream（边说边显示）
  └─ 其他方案 → 本地服务 41999 的 /audio/transcriptions
                  └─ 转交 App 的 /asr/host-transcribe
                       └─ 按方案协议调用云端或本地模型
```

Hana 的识别供应商「语音输入」下会出现内置豆包模型，以及你添加的每个方案（方案名即模型名）。

## 安装

把本仓库打包成 Hana App zip 后安装，或直接放入 `<HANA_HOME>/apps/voice-input`。
Release 里的 `voice-input-<版本>.zip` 就是可直接导入的安装包。

安装后打开卡片 → 添加方案 → 需要时下载本地模型；安装器会写入 Provider 并注入话筒脚本，重启 Hana 生效。

## 结构

```
index.js          App 路由、安装与状态、识别任务队列
manifest.json     capabilities、contributes（卡片、供应商）
voice/            识别方案目录、配置存储、协议适配器、本地模型运行时
service/          本地 ASR 服务（豆包流式 + OpenAI 兼容网关）
installer/        Provider / 服务 / 自启动 / 渲染层补丁
  src/             补丁业务脚本（由 scripts/build-patch.mjs 合成）
ui/               管理卡片
patch/            共用的 hana-patch 组件副本
scripts/           补丁构建脚本
```

## 宿主补丁

只做一件事：往 Hana 聊天页 `</body>` 前注入一行自己的脚本，话筒按钮由
`HanaSmartPatch` 在 DOM 上挂载，**不改宿主打包代码**。定位逻辑在共用组件
`patch/hana-patch.mjs`，按锚点识别页面、不写死路径；Hana 升级换渲染器目录后
重新执行即可。

补丁运行时只控制按钮可见性与角色隐藏，录音、计时、转写和写入输入框仍在
`installer/src/voice-mic-app.js`。录音计时只在按钮状态变化时重绘，不会被
2 秒兜底刷新打回 `0:00`。

修改补丁业务脚本后，在仓库根目录运行：

```bash
node scripts/build-patch.mjs
node scripts/build-patch.mjs --check
```

脚本会从工作区 `toast/HANA` 读取 `smart-patch.js`；独立 clone 时用
`--toolkit <dir>` 或 `HANA_TOOLKIT` 指向 hana-toolkit。

## 兼容

- Hana `1.5.118-beta` 起，已在 `1.6.2-beta` 实测。
- 与语音朗读完全独立：不同仓库、不同注入标记、不共用本地服务与端口。

## 说明

- 识别结果默认插入当前光标，可在卡片里改成插入草稿末尾。
- 云端协议需要自备 API Key，密钥只保存在本机 App 存储里，读给界面时只返回「已保存」。
