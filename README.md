# 语音输入与语音朗读 · Hana v2 App

![语音输入](assets/readme/hero.svg)

把语音转成文字，复用 Hana 原生话筒位置。管理界面是一张独立卡片，不占用 Hana 设置页。

## 功能

- 内置豆包输入法免费流式识别，边说边出字。
- 云端方案：OpenAI Whisper / GPT-4o Transcribe / Realtime、DeepSeek、Groq、Mistral、
  ElevenLabs、DashScope、Qwen Audio、火山引擎、MiMo、Step。
- 本地模型：Paraformer 中文小模型、SenseVoice int8 多语模型、Zipformer 中英 Mobile，
  从 sherpa-onnx 官方 Release 下载，离线识别。
- 卡片里添加、编辑、启停、切换方案；Hana 供应商「语音输入」下会以方案名列出模型。
- 识别结果可插入光标处或草稿末尾，支持 `Ctrl+Shift+M` 快捷键。

## 目录

```
work/apps/voice-input/    App 源码（manifest、入口、卡片、服务、安装器）
work/apps/voice-reader/   App 源码（manifest、入口、卡片、TTS 协议与流式播放）
```

## 安装

把 `work/apps/voice-input` 打包成 Hana App zip 后安装，或在开发环境直接放入
`<HANA_HOME>/apps/voice-input`。首次安装后需要重启 Hana，让 Provider 和渲染层补丁生效。

语音朗读同理：把 `work/apps/voice-reader` 打包成 Hana App zip 后安装，或在开发环境
直接放入 `<HANA_HOME>/apps/voice-reader`。它独立于语音输入，只提供 AI 回复的小喇叭、
自动朗读、云端 TTS 方案与流式播放。

## 兼容

- Hana `1.5.118-beta` 起。
- 渲染层补丁按内容锚点匹配，Hana 更新后如果锚点变化，安装器会拒绝并回滚。
- 本地模型运行在独立子进程，不影响 Hana 主进程。

## 说明

云端方案需要自备 API Key，密钥只保存在本机 App 存储中，界面只显示是否已保存。
