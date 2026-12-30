![橘猫对着麦克风说话，蓝色打字机印出文字](hero.webp)

# 语音输入

在 Hana 里点麦克风，说话时就能看到文字。停下来后可以继续编辑，确认后再发送。也可以在语音通话中使用识别，或转写已有的 PCM16 WAV 文件。

## 第一次使用

1. 使用 Hana 1.6.83-beta 或更高版本，在扩展商店安装「语音输入」，或从 [GitHub Releases](https://github.com/hayou2002/hana-voice-input/releases/latest) 下载以 app-voice-input 开头的 ZIP 并在 Hana 中导入。
2. 打开扩展卡片，展开「语音与隐私」，阅读说明后自行决定是否同意联网识别。
3. 检查代理设置。默认使用本机 7890 端口。如果没有运行 HTTP 代理，请清空端口并保存，改用直连。
4. 在 Hana 语音识别设置里选择「语音输入 · 豆包输入法（非官方）」下的流式听写模型。首次加载可能需要等待本地服务预热。

## 从旧版升级

0.1.6 改用 Hana 原生麦克风与模型列表，不再提供旧版多供应商、本地离线模型或自定义录音快捷键。更新前请备份旧设置。若列表仍有旧的「语音输入」供应商，请先切换到新版模型，再从 Hana 设置移除旧项。新版不会自动改写宿主文件或删除旧配置。

## 语音与隐私

本扩展使用豆包输入法非官方接口，与字节跳动及豆包输入法没有官方合作关系。识别需要联网，接口可能变更或停止服务。请确认使用场景符合相关服务条款，并避免发送敏感录音。

- 同意后，设备注册信息会发往 `log.snssdk.com` 或备用入口 `log-klink.zijieapi.com`，识别音频通过 WebSocket 发送到 `frontier-audio-ime-ws.doubao.com`。
- 识别服务由 Hana 托管，随已授权的扩展加载而预热。预热只进行本机自检，不开麦、不上传音频。撤回同意后停止服务并中止识别。
- 发布包申请 app/media.provide 注册语音识别模型，app/runtime.execute 与 app/runtime.native 用于启动本机 Node 服务，app/runtime.network 用于联网识别。无需另装 Node。服务使用随机回环端口，检查 Host、Origin 和随机授权凭据。网络请求由受管进程发出，清单中的 allowedHosts 不代表进程级网络隔离。
- 设备凭据保存在扩展数据目录，可能复用该目录下旧版 service 的设备凭据。

## 文件格式与依赖

接受 8–96 kHz、单声道或双声道的 16 位 PCM WAV。长音频优先在较安静处切段，每段最长 45 秒，按原顺序合并文字。

第三方依赖 ws、opusscript 和 libopus 的许可证随 vendor 分发。SDK 声明见 sdk/THIRD_PARTY_NOTICES.txt。

## 开发与验证

扩展源码位于 `voice-input/`。在仓库根目录运行 `node --test *.test.mjs`，使用 Hana App Creator 的 `pack_app.mjs` 打包 `voice-input/`，发布者为 `hayou2002`。测试覆盖流式回改、音频切段、本机鉴权和服务生命周期。真实通话与长文件转写仍需在目标设备上验证。
