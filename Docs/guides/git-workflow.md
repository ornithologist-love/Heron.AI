---
type: guide
---

# Git 子模块工作流

Heron.AI 的 `master` 保存产品实现、工作区包及唯一的 DSH 子模块指针。DSH 的运行版本由父仓 Gitlink 固定。初始化见 [本地开发指南](../../DEVELOPMENT.md)。首次检出子模块处于 detached HEAD 是正常状态。

产品行为在 Heron.AI 的 common、业务或宿主包中修改；DSH 源码只接受不含业务的通用口子、修复与通用功能，产物不接受任何改写。补丁提交存 GitHub fork。DSH 升级先按下文"DSH 分支模型"在 fork 上准备新开发线，将子模块切到新开发线的提交，同步 config/upstreams.json，再运行 npm run dsh:lock 更新官方预编译产物锁，审查官方版本和完整性；同步依赖清单与根锁文件后，仅用 pnpm install --frozen-lockfile 安装，运行 npm run build 完整构建与对应运行验证；最后提交产品适配及 gitlink。旧的 fork 分支和点修标签可以保留供历史追溯，运行与构建不依赖它们。

## DSH 分支模型

DSH fork 为 `github.com/ornithologist-love/deepseek-harness`，配置为 `origin`；分支各有固定职责：

| 引用 | 职责 | 规则 |
| --- | --- | --- |
| `upstream/dsh-v<版本>` 分支 | 基线 | 指向官方 Tag `dsh-v<版本>` 的提交（Tag 同步到 fork），只读，永不提交或移动 |
| `feature/dsh-v<版本>` | 开发线兼交付线，Heron.AI gitlink 取自这里 | 从基线 Tag 开出，通用口子、修复与通用功能逐个提交在这里；每个提交只做一件事、不含业务，提交说明只写标题与几行要点，不写 `Upstream-PR` 等尾注 |
| `archive/<版本>/<日期>` Tag | 归档 | 改写已推送的开发线前给旧 tip 打 Tag |

归档 Tag 的原因：Heron.AI 按提交固定 DSH，旧提交一旦不在任何分支或 Tag 上，对应版本的 Heron.AI 就无法再检出。失去可取引用的提交会让历史版本无法恢复。开发线平时只追加提交；确需改写时先打归档 Tag，再更新分支，最后提交父仓 gitlink。


**升级到新的官方 Tag**：

1. 从 `upstream` 拉取新 Tag，推到 fork，并在该 Tag 上建 `upstream/dsh-v<新版本>` 基线分支。
2. 从基线开 `feature/dsh-v<新版本>`，按顺序 cherry-pick 旧开发线 `<旧Tag>..feature/dsh-v<旧版本>` 的提交；上游已合入的口子跳过，冲突就地解决。
3. 用 `git range-diff <旧Tag>..feature/dsh-v<旧版本> <新Tag>..feature/dsh-v<新版本>` 逐个核对：哪些搬过来、哪些丢弃、哪些改过。
4. 经用户授权后推送基线与新开发线到 fork。
5. 父仓同步 gitlink、`.gitmodules` 中的 DSH 开发线和 `config/upstreams.json` 中的官方基线，按上文完成依赖、构建与验证后提交。

旧开发线保留，不删除。

## 工作台源码与上游补丁

工作台在 `packages/common/docking` 随 Heron.AI 提交。上游 Better Sidebar 供选择性引入修复，初始来源见 [依赖来源](dependencies.md)。

在上游检出中审查要引入的提交并导出补丁，再从 Heron.AI 仓根导入。上游补丁的路径相对其仓库根目录，`--directory` 将路径映射到工作台包，`git am` 保留原作者和提交说明。

```bash
git -C <上游检出> format-patch -1 <提交> -o <补丁输出目录>
git am --directory=packages/common/docking <补丁文件>
```

逐个核对补丁范围，并用标准构建和实际宿主验证受影响的功能。导入上游代码时保留原许可证及署名。

`.gitmodules` 保存 DSH fork 的克隆地址，`config/upstreams.json` 保存上游来源和基准。交付 DSH 子模块指针前先确认对应提交可从 fork 获取，推送须获得用户授权。
