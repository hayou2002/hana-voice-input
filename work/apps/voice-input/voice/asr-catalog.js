/**
 * 语音识别预设与本地模型清单。
 *
 * 从 voice-reader 迁出：识别属于「语音输入」的职责，
 * 朗读扩展只保留 TTS，不再持有这份目录。
 */


/* ── ASR 预设目录 ── */

export const ASR_PRESETS = [
  {
    id: "openai-whisper",
    label: "OpenAI Whisper",
    category: "cloud",
    model: "whisper-1",
    baseUrl: "https://api.openai.com/v1",
    hint: "任何提供 /audio/transcriptions 的服务都能用，包括中转站。",
  },
  {
    id: "openai-gpt4o",
    label: "OpenAI GPT-4o Transcribe",
    category: "cloud",
    model: "gpt-4o-mini-transcribe",
    baseUrl: "https://api.openai.com/v1",
    hint: "OpenAI 新一代转写模型，支持语言提示。",
  },
  {
    id: "groq",
    label: "Groq Whisper",
    category: "cloud",
    model: "whisper-large-v3-turbo",
    baseUrl: "https://api.groq.com/openai/v1",
    hint: "Groq 托管 Whisper，速度快；OpenAI 兼容 /audio/transcriptions。",
  },
  {
    id: "mistral",
    label: "Mistral Voxtral",
    category: "cloud",
    model: "voxtral-mini-latest",
    baseUrl: "https://api.mistral.ai/v1",
    hint: "Mistral 的音频转写端点，OpenAI 兼容。",
  },
  {
    id: "deepseek",
    label: "DeepSeek ASR",
    category: "cloud",
    model: "deepseek-asr",
    baseUrl: "https://api.deepseek.com/v1",
    hint: "DeepSeek /v1/tools/asr，仅接受 WAV。",
  },
  {
    id: "elevenlabs",
    label: "ElevenLabs Scribe",
    category: "cloud",
    model: "scribe_v2",
    baseUrl: "https://api.elevenlabs.io",
    hint: "ElevenLabs /speech-to-text，使用 xi-api-key。",
  },
  {
    id: "dashscope",
    label: "DashScope Qwen ASR",
    category: "cloud",
    model: "qwen3-asr-flash",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    hint: "阿里云百炼 Qwen 语音识别，chat/completions + asr_options。",
  },
  {
    id: "qwen-audio",
    label: "Qwen Audio",
    category: "cloud",
    model: "qwen-audio-3.0-asr-flash",
    baseUrl: "https://dashscope.aliyuncs.com/api/v1",
    hint: "DashScope 多模态音频输入，文件转写。",
  },
  {
    id: "mimo",
    label: "MiMo 语音识别",
    category: "cloud",
    model: "mimo-v2.5-asr",
    baseUrl: "https://api.xiaomimimo.com/v1",
    hint: "走小米 MiMo 的 chat/completions 音频输入。",
  },
  {
    id: "step",
    label: "阶跃星辰 ASR",
    category: "cloud",
    model: "stepaudio-2.5-asr",
    baseUrl: "https://api.stepfun.com",
    hint: "StepFun /audio/asr/sse，PCM base64 输入。",
  },
  {
    id: "volcengine",
    label: "火山 BigASR",
    category: "cloud",
    model: "bigasr",
    baseUrl: "https://openspeech.bytedance.com",
    hint: "火山引擎大模型录音文件识别。",
  },
  {
    id: "openai-realtime",
    label: "OpenAI Realtime",
    category: "cloud",
    model: "gpt-live-transcribe",
    baseUrl: "wss://api.openai.com/v1/realtime",
    hint: "OpenAI Realtime 转写，走 WebSocket；录音结束后按 PCM 分块发送。",
  },
  {
    id: "doubao-ime",
    label: "豆包输入法（免费）",
    category: "service",
    model: "doubao-ime-asr",
    baseUrl: "http://127.0.0.1:41999",
    hint: "复用「语音输入」扩展的本地流式识别服务，无需密钥。",
  },
  {
    id: "system",
    label: "系统语音识别",
    category: "device",
    model: "system",
    baseUrl: "",
    hint: "使用操作系统自带的语音识别；能否转写文件由平台决定。",
  },
  {
    id: "local-sherpa",
    label: "本地模型（sherpa-onnx）",
    category: "local",
    model: "",
    baseUrl: "",
    hint: "下载官方离线模型后在本机识别，不联网。",
  },
];

export const ASR_BY_ID = new Map(ASR_PRESETS.map((item) => [item.id, item]));

/** 与 Kelivo 相同的官方模型；另加一个更轻的流式 Zipformer-small。 */
export const LOCAL_ASR_MODELS = [
  {
    id: "paraformer-zh-small-2024-03-09",
    name: "Paraformer 中文小模型",
    bytes: 77920048,
    downloadBytes: 77920048,
    description: "中文优先，兼顾简单英文，下载约 78 MB。",
    architecture: "paraformer",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2",
    requiredFiles: ["model.int8.onnx", "tokens.txt"],
  },
  {
    id: "sense-voice-multilingual-int8-2025-09-09",
    name: "SenseVoice int8 多语模型",
    bytes: 165783878,
    downloadBytes: 165783878,
    description: "支持中文、英文、粤语、日语和韩语，下载约 166 MB。",
    architecture: "senseVoice",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    requiredFiles: ["model.int8.onnx", "tokens.txt"],
  },
  {
    id: "zipformer-zh-en-mobile-2023-02-20",
    name: "Zipformer 中英 Mobile",
    bytes: 346965352,
    downloadBytes: 346965352,
    description: "中英双语流式识别，下载约 347 MB。",
    architecture: "streamingZipformer",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20-mobile.tar.bz2",
    requiredFiles: [
      "encoder-epoch-99-avg-1.int8.onnx",
      "decoder-epoch-99-avg-1.onnx",
      "joiner-epoch-99-avg-1.int8.onnx",
      "tokens.txt",
    ],
  },
];

export const LOCAL_ASR_BY_ID = new Map(LOCAL_ASR_MODELS.map((item) => [item.id, item]));
