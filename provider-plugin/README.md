# 豆包输入法免费 ASR Provider

这是一个 Hana 本地 provider 插件。它把 `http://127.0.0.1:41999` 上的豆包输入法服务注册成
`设置 → 多媒体 → 语音识别` 里的一个可选模型：

- Provider：`豆包输入法（免费 ASR）`
- 模型：`豆包输入法（免费）`
- 流式模型：`豆包输入法（免费流式）`
- 协议：批量走 Hana 内置的 `volcengine-bigasr-transcription`，流式走
  `openai-realtime-transcription`，由本地服务把两种协议都接到豆包输入法
- 认证：无（`authType: none`）

实际识别由 `voice-input` 扩展内置的本地服务完成。该服务复用豆包输入法客户端的
流式 ASR 协议，设备注册与识别均在本机进行；它属于非官方协议，可能随豆包客户端更新失效。
只建议个人自用，不要把它当作稳定商业 API。
