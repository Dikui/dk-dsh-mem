# 项目推送规则

- 仓库公开性：public（https://github.com/Dikui/dk-dsh-mem）
- 受保护分支：`main`（需先经本机检查后显式推送）
- 允许推送的 remote 与目标分支：remote `origin`（https://github.com/Dikui/dk-dsh-mem.git，本机使用 GitHub SSH 推送），目标分支 `main`
- 提交约定：Conventional Commits（如 `feat: ...`、`fix: ...`）
- 测试假数据目录及来源：`test/memory-store.test.mjs`、`test/memory-engine.test.mjs`、`scripts/eval/dataset-long-horizon.mjs`、`scripts/eval-memory.mjs` 中的硬编码测试假凭据（仅用于验证 `containsSecret` / `SECRET_DETECTED` 拦截护栏）

## 版本文件

- `package.json` 的 `version`

## 限定豁免

```safe-push-allow
test/memory-store.test.mjs (sk-proj-[a-z0-9]+|ghp_[a-z0-9]+|AKIA[A-Z0-9]+|-----BEGIN RSA PRIVATE[ ]KEY-----)
test/memory-engine.test.mjs sk-proj-[a-z0-9]+
scripts/eval/dataset-long-horizon.mjs (sk-live[0-9a-z]+|ghp_[A-Z0-9]+)
scripts/eval-long-horizon.mjs apiKey:[ ]options\.apiKey
```
