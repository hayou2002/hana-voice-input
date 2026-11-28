# 语音输入

Hana v2 扩展应用：只负责语音转文字，不含语音朗读或语音合成。

它复用 Hana 主聊天和 `Alt+Space` 快速聊天的原生话筒位置，把识别结果写入当前输入框，不自动发送。
管理界面是一张独立卡片，默认钉在画布上，不占用 Hana 设置页。

## 识别方案

卡片里可以添加多个方案，当前选中的方案就是 Hana 的识别模型：

| 类别 | 方案 |
| --- | --- |
| 内置 | 豆包输入法（免费流式，走本地服务 41999） |
| 云端 | OpenAI Whisper、OpenAI GPT-4o Transcribe、OpenAI Realtime、DeepSeek、Groq、Mistral、ElevenLabs、DashScope、Qwen Audio、火山引擎、MiMo、Step |
| 设备端 | 系统语音识别（文件转写不支持） |
| 本地 | Paraformer 中文小模型、SenseVoice int8 多语模型、Zipformer 中英 Mobile |

云端方案按协议各走各的实现：OpenAI 兼容、DeepSeek `/tools/asr`、ElevenLabs `/speech-to-text`、
DashScope 多模态、Qwen Audio、火山 BigASR、MiMo、Step SSE、OpenAI Realtime WebSocket。

本地模型从 sherpa-onnx 官方 Release 下载，识别在独立子进程里跑，不阻塞 Hana 主进程。
Zipformer 是流式模型，但当前卡片只做录音结束后的整段转写。

## 工作方式

```
Hana 话筒
  ├─ 豆包方案 → 本地服务 41999 的 /stream（边说边显示）
  └─ 其他方案 → 本地服务 41999 的 /audio/transcriptions
                  └─ 转交 App 的 /asr/host-transcribe
                       └─ 按方案协议调用云端或本地模型
```

Hana 的语音识别供应商「语音输入」下会出现：

- `豆包输入法（免费流式）`：内置流式模型；
- 你添加的每个方案：以方案名作为模型名，走网关。

卡片里点「设为当前」会把 Hana 的默认识别模型切到对应方案。

## 安装

1. 安装 App 后打开「语音输入」卡片。
2. 点「添加方案」，选择协议并填写配置。
3. 首次使用本地模型时，先在卡片里下载模型、安装运行时。
4. 需要补丁或服务时，卡片顶部会给出安装/启动入口。

安装器会写入 Provider 并给渲染层打话筒补丁；重启 Hana 生效。

## 目录

- `index.js`：App 路由、安装与状态、识别任务队列；
- `voice/`：识别方案目录、配置存储、协议适配器、本地模型运行时；
- `service/`：本地 ASR 服务（豆包流式 + OpenAI 兼容网关）；
- `installer/`：Provider/服务/自启动/渲染层补丁；
- `ui/`：管理卡片。

## 说明

- 识别结果默认插入当前光标，可在卡片里改成插入草稿末尾。
- 主聊天或快速聊天内按 `Ctrl+Shift+M` 开始或停止录音。
- 云端协议需要自备 API Key，密钥只保存在本机 App 存储里，读给界面时只返回「已保存」。
