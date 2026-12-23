# 命名模型配置

适用于内核和研究 CLI。仅支持 OpenAI 兼容 Chat Completions。桌面配置页另行开发。

## 使用

在仓库外创建受信任的 UTF-8 JSON 文件，例如用户主目录下的 `.lceda-agent/profiles.json`。配置决定密钥和请求的目的地，不加载工程提供的文件。不要在配置中写密钥。

```json
[
  {"id":"lab","provider":"ollama","model":"qwen2.5:7b"},
  {"id":"cloud","provider":"qwen","model":"qwen-plus","keyEnv":"QWEN_TOKEN_PLAN_CN_API_KEY"},
  {"id":"bailian-ds","provider":"qwen","model":"deepseek-v4.1-flash","keyEnv":"DASHSCOPE_API_KEY","mode":"native"},
  {"id":"work","provider":"compatible","model":"vendor/model","keyEnv":"WORK_KEY","baseUrl":"https://example.invalid/v1","mode":"text"}
]
```

```powershell
$env:WISH_PROFILES_FILE = Join-Path $HOME '.lceda-agent/profiles.json'
$env:WISH_PROVIDER = 'profile:lab'
```

使用上述环境运行原命令。切换只需改变 WISH_PROVIDER。显式选择失败时停止。未指定时沿用 auto 顺序，先 DeepSeek，再兼容端点，最后通义。研究入口不再强制通义，涉及费用的任务应显式选择。旧 compatible 配置现在必须设置 WISH_MODEL。

## 通过阿里云百炼使用 DeepSeek

`provider` 选择服务端点，`model` 选择该端点上的模型。`qwen` 路由到百炼 `dashscope.aliyuncs.com/compatible-mode/v1`，`deepseek` 路由到 DeepSeek 官方 `api.deepseek.com`。两家凭据不可混用。

为进程提供百炼的 `DASHSCOPE_API_KEY` 后，设置 `$env:WISH_PROVIDER = 'profile:bailian-ds'`。上述配置用 `keyEnv` 指定凭据，缺失即停止。直接设置 `WISH_PROVIDER=qwen` 时，内核读取 `QWEN_TOKEN_PLAN_CN_API_KEY`，模型由 `WISH_MODEL` 指定。

该模型在百炼 `native` 模式已通过工具回填和规划基准。`text` 模式已做离线验证，工具格式纠正会额外计入 HTTP 请求和 Token 用量。

## 接口与边界

- [readProfiles](../../src/agents/model-profiles.ts) 接受绝对路径，返回不含密钥的配置列表。id 为 1–64 位小写字母、数字、下划线或连字符，须唯一。model 必填，mode 为 native 或 text，默认 native。
- deepseek、qwen、openai 使用固定端点。compatible 必填 baseUrl，远程仅 HTTPS，本机回环可 HTTP。禁止 URL 凭据、查询和片段。上述四种通过 keyEnv 引用进程环境变量。ollama 固定在 127.0.0.1 的 11434 端口，不接收 keyEnv。仅在明确选择后解析该账号凭据。
- [resolveProvider](../../src/agents/key-source.ts) 返回实际模型和工具模式，调用方按任务解析一次。研究预算按最终模式计量。日志用 acceptanceModelId，不序列化 provider、原始错误、环境或完整端点。模型和配置名不得含秘密。
- 桌面端只向任务进程注入所选凭据，配置文件持久化原始字段，不回写解析后的 endpoint。切换不影响已运行任务。预设仅表示路由，不能据此宣称已经完成厂商实测。
- 回归命令为 `node --test tests/model-profiles.test.ts tests/model-benchmark.test.ts tests/provider-selection.test.ts tests/typec-input.test.ts tests/research-propose.test.ts`。
