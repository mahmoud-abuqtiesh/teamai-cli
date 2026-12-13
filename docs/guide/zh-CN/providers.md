# Git Provider

> 本文是 [TeamAI CLI 使用指南](../../usage-guide.zh-CN.md) 的一部分。

---

TeamAI CLI 通过 provider 抽象层支持多个 Git 托管平台。当前实现了八个：

| Provider | Host            | 认证方式                            | 建议场景              |
|----------|-----------------|--------------------------------------|----------------------|
| `github` | github.com      | `gh` CLI 或 `GITHUB_TOKEN` 环境变量  | 开源项目、外部用户    |
| `cnb`    | cnb.cool        | `cnb login` 或 `CNB_TOKEN` 环境变量  | CNB（云原生构建）用户 |
| `gitlab` | gitlab.com 或自托管实例 | `GITLAB_TOKEN` 环境变量              | GitLab / 企业自托管   |
| `gitcode`| gitcode.com     | `GITCODE_TOKEN` 环境变量或 init 交互粘贴 | GitCode（CSDN）用户 |
| `codeup` | codeup.aliyun.com | git 走 SSH Key，OpenAPI 走 `CODEUP_TOKEN`，或 init 交互粘贴 | 阿里云云效 Codeup 用户 |
| `git`    | 任意 Git host   | 系统 Git Credential Helper 或 SSH Key | 自建 Gitea 等其他平台 |
| `tgit`   | git.woa.com     | `gf` CLI（自动下载）+ `~/.netrc`     | 腾讯内部团队          |
| `phabricator` | 自托管的 Phabricator 或 Phorge 实例 | `arc install-certificate`（`~/.arcrc`）或 `PHABRICATOR_TOKEN` 环境变量 | 在 Differential 中评审的团队 |

## Provider 自动检测

`teamai init <input>`（或等价别名 `teamai init --repo <input>`）根据输入格式自动选择 provider：

```
your-org/your-repo                        → github（默认）
https://github.com/org/repo(.git)       → github
git@github.com:org/repo.git             → github
https://git.woa.com/team/repo(.git)     → tgit
git@git.woa.com:team/repo.git           → tgit
https://cnb.cool/org/repo(.git)         → cnb
git@cnb.cool:org/repo.git               → cnb
https://gitlab.com/org/repo(.git)       → gitlab
git@gitlab.com:org/repo.git             → gitlab
https://gitcode.com/org/repo(.git)      → gitcode
git@gitcode.com:org/repo.git            → gitcode
https://codeup.aliyun.com/org/group/repo(.git) → codeup
git@codeup.aliyun.com:org/group/repo.git → codeup
ssh://git@phabricator.example.com/source/repo.git → phabricator（已知的 Phabricator host）
https://phabricator.example.com/diffusion/R/repo.git → phabricator（已知的 Phabricator host）
https://git.example.com/group/repo.git  → git
git@git.example.com:group/repo.git      → git
```

Phabricator URL 按 host 识别，详见 [Phabricator Provider](#phabricator-providerphorge)。

初始化成功后，provider 选择会写入 team 仓库的 `teamai.yaml` 的 `provider` 字段，后续 `push` / `pull` 都按这个值来；成员用 `--provider` 保存在本机的选择优先于它（见下节）。

### 手动指定 provider（`--provider`）

```bash
teamai init https://gitlab.example.com/group/repo --provider git
```

取值：`tgit`、`github`、`cnb`、`gitlab`、`gitcode`、`codeup`、`phabricator`、`git`。`git` 不需要平台 token，用已有的 Git 凭据；PR/MR 需要自己到 Git 平台上创建。该选择只影响本机。自建 GitLab 用 `--provider gitlab` 时仍需设置 `GITLAB_URL` 和 `GITLAB_TOKEN`。

## 通用 Git Provider（自建/私有仓库）

完整 HTTPS 或 SSH URL 的 host 不在已知列表里，就用 `git`。例如：

```bash
teamai init https://code.qschou.com/Enterprise/arb-workflow-kit.git --scope user
# 或使用 SSH
teamai init git@code.qschou.com:Enterprise/arb-workflow-kit.git --scope user
```

通用 provider 保留克隆路径，包括原地址是否带 `.git` 后缀。Azure Repos 也使用此 provider：

```bash
teamai init https://dev.azure.com/org/project/_git/repo
```

通用 provider 不读取或保存平台 Token，而是让系统 `git` 处理认证：

- HTTPS：预先配置 Git Credential Helper；不要把用户名、密码或 Token 写进 URL。
- SSH：预先配置 SSH Key，并确保 `ssh-agent` 能访问私钥。

## GitHub Provider

### 认证

两种方式，**推荐用 `gh` CLI**：

**方式 1：`gh` CLI（推荐）**

```bash
# macOS
brew install gh

# Debian/Ubuntu
sudo apt install gh

# 其他平台见 https://cli.github.com/
```

安装后运行 `gh auth login`，或直接让 `teamai init` 触发交互式登录：

```bash
teamai init your-org/your-repo
# 检测到未登录时会自动调起 gh auth login --web（仅限交互式终端）
```

非交互式运行（stdin 不是 TTY，或设置了 `CI` / `TEAMAI_NONINTERACTIVE`）不会调起该登录：浏览器 device flow 无人完成，只会把任务挂到超时（[#711](https://github.com/Tencent/teamai-cli/issues/711)）。此时 `init` 立即失败并提示导出带 `repo` 权限的 `GITHUB_TOKEN`（或 `GH_TOKEN`）。

**方式 2：`GITHUB_TOKEN` 环境变量**

无法安装 `gh` CLI 的环境（CI、容器、受限 Linux）可以通过 [personal access token](https://github.com/settings/tokens) 认证：

```bash
export GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxx
teamai init your-org/your-repo
```

token 需要 `repo` 权限。`GH_TOKEN` 作为别名也会被识别。

MR/PR 导入回退到 GitHub REST API 时，元信息、提交列表或 diff 请求失败会在 AI 提炼前报告 HTTP 状态码和响应正文。请检查 PR 可见性、凭据或限流状态后重试。

### 默认分支

TeamAI 通过 `getDefaultBranch()` 自动识别默认分支：先看 `origin/HEAD`，再依次探测
`origin/main`、`origin/master`。`main` 和 `master` 都可以，无需改动仓库设置。

### 分支权限

同事有分支写权限、能开 pull request 就够了。主干保持保护。上报和学习记录走 `teamai-reports` 和 `teamai-learnings`。详见[Git 权限](distribution.md#git-权限)。

## TGit Provider（腾讯工蜂）

### 认证

`teamai init` 会自动下载工蜂 CLI `gf` 到 `~/.teamai/gf/`，然后在交互式终端里运行 `gf auth login`（支持 iOA SSO / 浏览器 device code / 手动 token）。登录后 token 存在 `~/.netrc`，所有后续 git 操作自动带上。

非交互式运行（stdin 不是 TTY，或设置了 `CI` / `TEAMAI_NONINTERACTIVE`）不会调起该登录，而是立即失败并提示先在交互式终端执行一次 `gf auth login`（[#711](https://github.com/Tencent/teamai-cli/issues/711)）。这里没有可替代的 token：`TGIT_TOKEN` 仅用于 REST API，git.woa.com 的 git 端点不接受它，因此无法用它 clone；登录一次之后，后续非交互式运行会复用它保存的凭据。

### 默认 email 域

TGit 会把 git commit email 默认配置为 `<username>@tencent.com`。GitHub Provider 不设默认域（让用户的全局 git 配置生效）。

## CNB Provider（cnb.cool）

CNB（[云原生构建](https://cnb.cool)）provider 是对官方 CLI `@cnbcool/cnb-cli` 的薄封装，思路与 TGit 一致：把认证、建仓、建 PR 等操作都委托给平台自己的 CLI。CLI 缺失时会通过 `npm i -g @cnbcool/cnb-cli` 自动安装。

### 认证

两种方式，与 GitHub Provider 对待 `GITHUB_TOKEN` 的思路一致：

**方式 1：`cnb login`（交互式，开发机推荐）**

```bash
cnb login --host cnb.cool   # OAuth2 device flow，登录后 `cnb git-credential` 为 git 提供凭据
teamai init https://cnb.cool/your-org/your-repo
```

> **为什么要带 `--host`**：`cnb` CLI 在未显式指定 host 时，会从当前目录第一个 git remote 推断平台地址。若在一个 remote 指向非 CNB 平台（如内网 git 服务器）的仓库里直接跑 `cnb login`，请求会被打到那个 host 并返回 `401`。显式 `--host cnb.cool` 可避免此问题（自托管实例改用对应域名）。由 `teamai init` 自动触发登录时，teamai 已按 `TEAMAI_CNB_HOST`（默认 `cnb.cool`）带上 `--host`，无需手动处理；该自动登录仅在交互式终端里发生，非交互式运行改为立即失败并提示设置 `CNB_TOKEN`（见方式 2，[#711](https://github.com/Tencent/teamai-cli/issues/711)）。

**方式 2：`CNB_TOKEN` 环境变量（headless / CI）**

```bash
export CNB_TOKEN=xxxxxxxx
teamai init https://cnb.cool/your-org/your-repo
```

设置 `CNB_TOKEN` 后无需 `cnb login`。用户名从 `cnb users get-user-info` 解析，也可用 `CNB_USERNAME` 覆盖。

> **组织和仓库都需在网页创建**：`cnb login` 的 OAuth 令牌不含创建组织（`group-manage:rw`）
> 或创建仓库（`group-resource:rw`）的权限，无法通过 CLI 创建。`teamai init` 遇到以下情况会打印
> 网页链接引导你创建后重新运行：
> - 组织不存在 → `https://cnb.cool/new/groups`
> - 组织存在但无权限建仓库 → `https://cnb.cool/new/repos`
>
> 若要让 CLI 直接创建，需改用带 `group-manage:rw` / `group-resource:rw` 权限的 access token（经 `CNB_TOKEN`）。

### 默认 email 域

CNB Provider 不设默认 email 域（同 GitHub）。

### host 范围与自托管

当前只支持公有社区平台 **cnb.cool**（唯一经过实测的 host），并且只在 URL 明确为 `cnb.cool` 时才会被选中，不会作为默认 fallback。

内部/企业自托管实例（如内网镜像）可通过 `TEAMAI_CNB_HOST` 覆盖 git host，但这类部署还必须给 `cnb` CLI 设置 `CNB_API_ENDPOINT`（以及 `CNB_WEB_ENDPOINT`）指向对应 API——本封装不代管这些端点，且尚未实测，暂不作为受支持配置。

## GitLab Provider（含自托管）

GitLab Provider 通过 GitLab **REST API v4** 工作，**不需要任何外部 CLI**——只依赖一个 Personal Access Token。这是新增 Provider 时推荐的形态：GitLab（含企业自托管实例）都有标准的 REST API，行为可预测。

### 认证

通过标准 GitLab 环境变量配置：

```bash
export GITLAB_URL=https://gitlab.example.com    # 自托管实例 base URL；默认 https://gitlab.com
export GITLAB_TOKEN=glpat-xxxxxxxxxxxxxxxx       # Personal Access Token，需要 api scope
export GITLAB_API_PREFIX=api/v4                  # API 路径前缀；默认 api/v4（标准 GitLab）
```

token 变量支持三个名字（按优先级）：`GITLAB_TOKEN` > `GITLAB_PRIVATE_TOKEN` > `GITLAB_PAT`。空值/纯空白视为未设置，会继续尝试下一个别名。

每次用户名查询都有 30 秒期限，包含读取响应正文。超时会视为无法获取身份；`init` 会重试一次查询，仍未获取到身份才报告认证失败。

`GITLAB_URL` **必须带 scheme**（`https://` 或 `http://`）。写成 `gitlab.example.com` 会在执行 GitLab 操作时报错退出，而不是静默回落到 gitlab.com。内网 http 实例、非标准端口、以及挂在子路径下的部署（`https://example.com/gitlab`）都会被完整保留，包括 clone URL。MR 导入也会在 API 请求中保留这个部署前缀，并从项目 ID 中排除它；MR URL 必须位于该实例路径下。

`GITLAB_API_PREFIX` 用于网关代理场景：某些自托管实例通过网关统一路由，GitLab API 被挂载到非标准路径（如 `/api/gitlab` 而不是标准的 `/api/v4`）。该配置也适用于 `teamai import --from-org` 的 group 仓库列表请求（包括所有分页）；未设置或为空时仍使用 `api/v4`。此时设置该变量可避免 405 错误。示例：

```bash
# 标准 GitLab 自托管（默认，无需设置 GITLAB_API_PREFIX）
export GITLAB_URL=https://gitlab.example.com
export GITLAB_TOKEN=glpat-xxx

# 网关代理场景（API 路径被改为 /api/gitlab）
export GITLAB_URL=https://code.company.com
export GITLAB_API_PREFIX=api/gitlab
export GITLAB_TOKEN=glpat-xxx
```

GitLab 创建 MR 的超时为 30 秒，reviewer 查询、创建请求及其响应体共用这一预算；init 改用其配置的推送超时。reviewer 查询超时会停止创建，其他 reviewer 查询失败仍按尽力而为处理。创建超时后，已推送的分支仍可用于手动发起评审。若创建请求已经发出，超时不能证明 GitLab 未创建 MR，重试前应先在平台上检查。

### 默认 email 域

GitLab Provider 不设默认 email 域（同 GitHub），使用用户的 git 全局配置。

## GitCode Provider（gitcode.com）

GitCode（gitcode.com，CSDN 旗下国内平台）使用 Gitee 风格的 **REST API v5**（`https://api.gitcode.com/api/v5`），不需要任何外部 CLI，只依赖一个 Personal Access Token。结构上参照 GitLab Provider，但 API 方言与 GitLab 完全不同（独立 API 域名、`Authorization: Bearer` 认证、PR 用 `head`/`base`/`title`/`body`、whoami 用 `login`）。

### 认证

按优先级解析 token：

1. `GITCODE_TOKEN`（主）
2. `GC_TOKEN`（别名，兼容 gitcode-cli 用户已有的环境变量）
3. `~/.netrc` 中的 `machine gitcode.com` 条目

```bash
export GITCODE_TOKEN=xxxxxxxxxxxx
```

在 GitCode → 设置 / Settings → Access Tokens（私人令牌）生成 PAT。

**交互式登录**：首次 `teamai init` 若未配置 token，会提示粘贴一次 PAT，验证通过后写入 `~/.netrc`（权限 `0600`）供后续命令与 `git push` 复用。CI / 无头环境请直接配置 `GITCODE_TOKEN`，不会触发交互。

### 命名空间

GitCode 命名空间为单层（用户或组织），仓库地址形如 `owner/repo`，不支持多级子组。仅支持公有云 `gitcode.com`。

### 默认 email 域

GitCode 不设默认 email 域，使用用户的 git 全局配置。

## Codeup Provider（codeup.aliyun.com）

Codeup（阿里云云效代码管理，codeup.aliyun.com）使用云效 OpenAPI（`https://openapi-rdc.aliyuncs.com`），不需要任何外部 CLI，只依赖一个个人访问令牌。结构上参照 GitCode Provider，但 API 方言完全不同：独立 API 域名、`x-yunxiao-token` 认证、合并请求以「变更请求（changeRequest）」形式通过 `sourceBranch`/`targetBranch`/`sourceProjectId`/`targetProjectId` 创建、whoami 用 `username`。

### 认证

Git 传输与 API 调用使用各自的凭据：

- **Git 传输（clone/push）**：跟随你输入的 URL —— `https://codeup.aliyun.com/...` 走 HTTPS；SSH URL 或 `org/group/repo` 短格式走 SSH（`git@codeup.aliyun.com:org/group/repo.git`），由本机 SSH Key 认证，与通用 `git` provider 一致。PAT 不会进入克隆 URL：配置了 token 时，HTTPS 克隆会在每次运行时以 `http.extraHeader` 注入 Basic 凭据（用户名固定为 `oauth2` —— Codeup 只校验令牌），凭据不会落进克隆目录的 `.git/config`；没有 token 时由你本机的 git 凭据配置认证。`CODEUP_TRANSPORT=https` 或 `CODEUP_TRANSPORT=ssh` 可强制指定。
- **OpenAPI（创建合并请求）**：云效个人访问令牌，按以下顺序解析：

1. `CODEUP_TOKEN`（主）
2. `YUNXIAO_TOKEN`（别名，兼容云效 CLI 用户的习惯）
3. `~/.netrc` 中的 `machine codeup.aliyun.com` 条目

```bash
export CODEUP_TOKEN=pt-xxxxxxxxxxxx
```

在 Codeup → 个人设置 / Personal Settings → 个人访问令牌 / Access Tokens 生成 PAT。

**交互式登录**：首次 `teamai init` 若未配置 token，会提示粘贴一次 PAT，验证通过后写入 `~/.netrc`（权限 `0600`）供后续命令使用。CI / 无头环境请直接配置 `CODEUP_TOKEN`，不会触发交互。

### 组织与仓库寻址

OpenAPI 路径需要数字形式的 `organizationId` 和 `repositoryId`：

- `organizationId`（中心版实际必需）：云效 组织管理 → 基本信息 中的数字企业标识。设置 `CODEUP_ORG_ID` 环境变量 —— 只有 codeup 权限范围的 PAT（常见情况）无法从用户接口解析它，URL 第一段组织*路径*也不被仓库级 API 接受。有平台权限范围的 PAT 会自动解析用户的 `lastOrganization`。交互式 `teamai init` 会询问缺失的企业标识并保存到 `~/.teamai/codeup.json`；Region 版部署不需要它。
- `repositoryId`：从 `org/group/repo` 路径自动解析。

设置 `CODEUP_API_BASE_URL`（可选配合 `YUNXIAO_EDITION=region`）可指向 Region 版云效部署；默认为中心版 `https://openapi-rdc.aliyuncs.com`。

```bash
export CODEUP_TOKEN=pt-xxxxxxxxxxxx
export CODEUP_ORG_ID=64700f00f1234
```

合并请求的 web URL 形如 `https://codeup.aliyun.com/<org/group/repo>/change/<id>`。同一对分支重复创建未合并的 MR 会返回 HTTP 409 并附带已有 MR 的链接。

### 命名空间

Codeup 仓库路径为多级（组织 → 可选嵌套群组 → 仓库），地址形如 `org/repo` 或 `org/group/subgroup/repo`，完整路径会被保留。带 `.git` 标记的浏览器地址没有歧义（`…/repo.git/tree/main` 即仓库 `…/repo` 的浏览路由）；不带 `.git` 且「路由名段后还有子路径」的浏览器地址（如 `.../repo/tree/main`）既可读作路由后缀也可读作嵌套群组，会直接报错并列出两种解读 —— 请改用 `.git` 克隆地址或短格式来明确指定。克隆地址（任何 SSH 形式或带 `.git` 的路径）与短格式会保留每一段。仅支持公有云 `codeup.aliyun.com`。不支持自动创建仓库，请先在网页上创建。

### 评审人

`teamai.yaml` 的 reviewers 不会翻译为 Codeup 的评审人指派：OpenAPI 需要数字形式的 `reviewerUserIds`，TeamAI 不解析它。MR 标题/描述中仍会列出评审人。

### 默认 email 域

Codeup 不设默认 email 域，使用用户的 git 全局配置。

## Phabricator Provider（Phorge）

Phabricator 和 Phorge 用 Diffusion 托管 team 仓库，用 Differential 评审变更。
Git 用你自己的 SSH Key 或 Git Credential Helper 克隆和推送，与通用 `git` provider 一致。
TeamAI 通过 Phabricator 的 API Conduit 创建和更新 revision，不需要其他 CLI。

### 认证

为你的实例运行一次 `arc install-certificate`：

```bash
arc install-certificate https://phabricator.example.com
```

它把 Conduit API token 写入 `~/.arcrc`（Windows 上是 `%APPDATA%\.arcrc`），TeamAI 从那里读取 token。
没有 `arc` 或在 CI 中，设置实例地址和在 Settings > Conduit API Tokens 生成的 token：

```bash
export PHABRICATOR_URL=https://phabricator.example.com
export PHABRICATOR_TOKEN=api-xxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

`PHABRICATOR_TOKEN` 只对 `PHABRICATOR_URL` 指向的实例优先于 `~/.arcrc`。
TeamAI 从不把它发给其他 host；没有设置 `PHABRICATOR_URL` 时会忽略它。
`teamai doctor` 会检查 token 是否可用。

### 仓库 URL 与检测

使用 Diffusion 的克隆 URL，SSH 或 HTTPS 均可；实例以纯 HTTP 提供服务时也可以用 HTTP：

```bash
teamai init ssh://git@phabricator.example.com/source/team-ai.git
teamai init https://phabricator.example.com/diffusion/TEAM/team-ai.git
```

路径为 `/source/<name>.git`、`/diffusion/<CALLSIGN>/<name>.git` 或 `/diffusion/<id>/<name>.git`。
callsign 只能是大写字母。
内嵌凭据的 URL 会被拒绝；请使用 SSH Key 或 Git Credential Helper。

URL 的路径是 Diffusion 路径，且 host 是 `~/.arcrc` 中的 host、`PHABRICATOR_URL` 的 host，或 `TEAMAI_PHABRICATOR_HOST`（逗号分隔）列出的 host 时，会被识别为 `phabricator`。
`teamai init` 还会对带 Diffusion 路径的未知 host 发起不带 token 的 HTTPS 请求，看它是否以 Phabricator 的方式应答。
`--provider phabricator` 会跳过检测。

SSH host 与 Web host 不同时，例如 `https://phabricator.example.com` 的克隆地址是 `ssh://git@vcs.example.com/source/team-ai.git`，列出 SSH host：

```bash
export TEAMAI_PHABRICATOR_HOST=vcs.example.com
```

TeamAI 会通过 `PHABRICATOR_URL`（如已设置）访问该 host 的实例，否则使用 `~/.arcrc` 中唯一的实例。
`~/.arcrc` 中有多个实例时，还要设置 `PHABRICATOR_URL=https://phabricator.example.com`。
`~/.arcrc` 中该实例的 token 仍然适用。

Diffusion 必须列出成员克隆所用的 SSH URL：将 `diffusion.ssh-host`（以及 `diffusion.ssh-port`）设为该 host，或把该 URL 添加为可读的自定义 URI。

`teamai push` 发送变更前，会检查 git 拉取 origin 所用的 URL 是否为它找到的仓库所服务的克隆 URI（未禁用且可读）。
不是时（例如 SSH host 解析到了另一个实例，或 `teamai.yaml` 的 `repo:` 指向的仓库与 origin 不同），不会创建或更新 revision，也不会上传任何内容；变更留在团队仓库克隆的本地分支上。
URL 的比较方式与 Phorge 相同：按协议族、host、端口和路径比较，忽略用户名、`.git`，以及 `/diffusion/<CALLSIGN>` 或 `/diffusion/<id>` 之后的名称。
`insteadOf` 改写会生效，ssh 的 host 和端口按 `ssh -G` 从 `~/.ssh/config` 解析的结果取值；`GIT_SSH_COMMAND` 中的 `-F` 或 `-p` 不会被考虑。

TeamAI 不创建仓库。
请先在 Diffusion 中创建；仓库不存在时，`teamai init` 会打印 Diffusion 创建表单的链接并停止。

### 推送与评审

`teamai push` 为每个变更创建一个 Differential revision，并把 `teamai.yaml` 的 reviewers 加为评审人。
它像 `arc diff` 一样把 diff 上传到 revision，不向 origin 推送分支。
变更提交在团队仓库克隆的本地分支上，分支名为 `teamai/push/<user>/<time>`，revision 把它记录为自己的分支。
评审人是 Phabricator 用户名，或以 `#<slug>` 表示的项目。
在 YAML 中项目要加引号，因为 `#` 在 YAML 中表示注释：

```yaml
provider: phabricator
reviewers:
  - alice
  - "#agent-resources"
```

Phabricator 不认识的评审人会被跳过并给出警告。
推送者本人不会被加为自己 revision 的评审人，因为 Phabricator 拒绝作者担任评审人。
revision 仍处于打开状态时再次推送同一资源，TeamAI 会在当前默认分支上重建该本地分支，并用新的 diff 更新同一个 revision。
没有任何改动的推送不会上传 diff。
revision 落地或被放弃后，下一次 `teamai push` 会删除该本地分支，再次推送该资源会创建新的 revision。
其他提交变更的命令（例如带评审人的 `teamai init` 和 `teamai remove`）在 revision 创建后立即删除它们的本地分支。
revision 无法创建时，本地分支会保留，命令会说明它的位置；重新运行该命令即可重试。

### 落地

TeamAI 从不落地（land）revision。
revision 被接受后，由评审人用 arc 落地：

```bash
arc patch D123
arc land
```

`arc land` 会关闭该 revision。

### 需要注意

- 有两个流程仍会推送分支，因为其他机器要从 origin 读取它：工作流运行（它的 pull request 步骤从运行推送的分支创建 revision），以及 learning 晋升（它推送一个 `teamai/push/` 分支）。
  报告和 learnings 也仍在各自的分支 `teamai-reports` 和 `teamai-learnings` 上。
- Phabricator 的危险变更保护（dangerous change protection）会拒绝改写或删除分支的推送。
  所以由 learning 晋升推送的分支，或由仍为每个变更推送分支的旧版 TeamAI 推送的分支，会留在服务器上，直到管理员删除它们。
  这些旧版本创建的 revision 今后从本地分支更新，它在 origin 上的旧分支保持原样。
- 工作流运行成功后会删除它在 origin 上的分支，`teamai doctor --fix` 会清理运行留下的内容（[运行留下的分支](workflow.md#运行留下的分支)）。
  在 Phabricator 仓库上，这些删除以及任何改写分支的工作流步骤，都需要该仓库允许危险变更。
  否则这些分支会保留，运行给出警告，之后每次 `teamai doctor --fix` 都会再试。
- 每个二进制文件都在一次请求中上传，而 Phabricator 单次请求最多存储 8 MB。
  更大的二进制文件无法上传，revision 也不会被创建或更新。
- 查找一个分支的 revision 时，最多读取仓库的 1,000 个 revision。
  仓库中的 revision 更多时，查找会失败，而不是根据部分列表作答。

### 默认 email 域

Phabricator Provider 不设默认 email 域，使用用户的 git 全局配置。

## 在 `teamai.yaml` 中指定 Provider

除了 URL 自动检测，也可以在 team 仓库的 `teamai.yaml` 中显式写 `provider: github`、`provider: tgit`、`provider: cnb`、`provider: gitlab`、`provider: gitcode`、`provider: codeup`、`provider: phabricator` 或 `provider: git` 强制切换。一个典型的 `teamai.yaml`：

```yaml
team: my-team
description: TeamAI shared resources
repo: https://github.com/your-org/your-repo.git
provider: github
reviewers:
  - alice
  - bob
```

## 新增 Provider

Provider 层的内部实现和新增 provider 的步骤见 [Adding a Git provider](../../dev/adding-a-provider.md)。
