# 冲鸭 · Goduck 鸿蒙端（ArkWeb 壳）

应用名「冲鸭」（launcher 显示名，string.json 双层 label）；技术标识沿用 Goduck：bundleName `com.goduck.app`、preferences 名不变（改名不丢已存的服务地址与凭据）。

加载平台 nginx 同源入口的 WebView 壳应用：前端 + `/api` 同源，SSE 流式对话、WS 语音、cookie 会话、附件上传均走 ArkWeb（Chromium 内核）原生浏览器行为，壳层不干预前端主题与功能逻辑。

## 环境与工具链

- DevEco Studio（含 SDK；本机安装路径见 IDE 实际位置）
- 目标设备：HarmonyOS NEXT 手机（Pura X），开发者模式 + USB 调试已开启

## 构建 / 安装到手机（推荐走 IDE）

1. DevEco Studio → Open → 选择本目录 `mobile/harmony`
2. 首次打开：File → Project Structure → Signing Configs → 勾选 *Automatically generate signature* 并登录华为账号（自动注册本机设备）
3. USB 连接手机，工具栏选择设备后点 **Run**：编译 → 签名 → 安装 → 拉起

## 服务地址配置（凭据纪律）

**仓库零明文地址**（开源纪律，对齐项目 `.env` 约定）：App 首次启动出现引导面板，由使用者输入服务地址，**仅持久化到设备本机（preferences），不进入任何提交内容**。连不上时在错误卡片点“更改服务地址”可随时切换。

地址来源二选一（要求单一 origin 同源提供 `/` 前端与 `/api` 后端代理，即平台 nginx 入口）：

| 场景 | 取值形态 |
|---|---|
| 内网 | `http://<内网 nginx 地址>:80`（手机与服务器同网段） |
| 公网 / 内外网通用 | `https://<ddnsto 域名>`（隧道目标须指向 nginx :80——后端 `/api` 仅由 nginx 代理提供，未单独穿透） |

ddnsto 隧道域名内外网均可解析使用，配置后即实现**非内网环境正常使用**（SSE/WS 经隧道中继，真机验证见下）。

生产 nginx 全站 basic auth：凭据在 App 内录入一次后仅保存在设备本机（preferences，随卸载清除），后续请求由壳层自动代答。

## 命令行构建（可选，用于 CI/脚本）

```powershell
cd mobile/harmony
& "<DevEco Studio>\tools\ohpm\bin\ohpm.bat" install --all
& "<DevEco Studio>\tools\hvigor\bin\hvigorw.bat" assembleHap --mode module -p product=default -p buildMode=debug
```

产物：`entry/build/default/outputs/default/*.hap`（CLI 构建不带签名，安装仍需 IDE 自动签名或 hdc 侧签名；如报 `spawn java ENOENT`，把 IDE 自带 JBR `<DevEco Studio>\jbr\bin` 加入 PATH）。

## 发布打包与分发安装（免 USB 调试）

当前 IDE 的 *Automatically generate signature* 生成的是**调试签名**：调试 Profile 只登记了 USB 连过的设备 UDID，hap 只能装到这些设备。要走出调试设备圈，需换**发布（release）签名**——但注意 NEXT 的关键规则（下表）：**发布签名包不能侧装，只能经应用市场渠道分发**。

1. **AGC 建应用**：[AppGallery Connect](https://developer.huawei.com/consumer/cn/service/josp/agc/index.html) → 我的项目 → 创建项目 → 添加应用 → 平台选 HarmonyOS（API 12+），应用名「冲鸭」，包名填 `com.goduck.app`（须与 AppScope/app.json5 的 bundleName 一致）。个人实名账号即可申请发布证书，无需上架。
2. **生成密钥与 CSR**：DevEco → Build → Generate Key and CSR → 新建 `.p12`（设密码/别名）→ 产出 `.csr`。`.p12` 与密码只留本机，不入库（凭据纪律）。
3. **AGC 签发发布证书与 Profile**：AGC → 用户与访问 → 证书 → 新建「**分发证书**」→ 上传 CSR → 下载 `.cer`；回到项目 → 证书、APP ID 与 Profile → 新增 Profile，类型选「**发布**」→ 关联该证书 → 下载 `.p7b`。
4. **DevEco 配置签名**：File → Project Structure → Signing Configs → 取消自动签名 → 手动填 Keystore(.p12)+密码、Certificate(.cer)、Profile(.p7b) → Apply。签名信息会写进 `build-profile.json5`（本机路径与密码明文）——不入库。
5. **构建 release hap**：Build Mode 选 release 后 Build → Build Hap(s)/APP；产物 `entry/build/<mode>/outputs/default/`（认准带 `signed` 的文件）。CLI 等价：`hvigorw assembleHap --mode module -p product=default -p buildMode=release`。新 DevEco 签名材料落本地 `.sign/sign-config.json5`（已被 .gitignore 覆盖，密码为 IDE 加密串，无入库风险）。

**安装矩阵（HarmonyOS NEXT 实测规则）**：

| 包类型 | 可装途径 |
|---|---|
| 调试签名（UDID 已登记） | `hdc app install`（USB 或无线 `hdc tconn`）；仅限调试 Profile 登记的设备 |
| 发布签名（Profile 内 `app-distribution-type: app_gallery`） | **仅应用市场渠道**：AGC 内部测试或上架。hdc / 文件管理器侧装一律 `9568322 not trusted app source`（系统设计行为，签名材料正确也会被拒） |
| 无签名 / 文件管理器直点 | NEXT 无任何安装入口（点开无反应属预期） |

免 USB 线装机：

| 路径 | 操作 | 适用 |
|---|---|---|
| 调试签名 + 无线 hdc | 手机：设置 → 系统和更新 → 开发者选项 → 无线调试（记 IP:端口，随会话变）；PC 同 WiFi `hdc tconn <IP>:<端口>` → `hdc app install <调试签名hap>` | 自用最快；调试 Profile 到期重新自动签名即续 |
| AGC 内部测试（发布签名正规渠道） | DevEco「构建 → 构建 APP」出 `.app` → AGC 我的项目 → 冲鸭 → 内部测试 → 新建测试上传包 → 添加自己华为账号为测试员 → 手机端 应用市场 → 我的 → 内部测试 → 安装 | 发布签名唯一免线途径；不经过上架审核 |
| 上架应用市场 | 同上但走提审 | 唯一"任何人点开即装"；壳应用需隐私政策等合规材料 |

覆盖安装注意：调试证书与发布证书互不相同——同包名跨签名禁止覆盖安装，切换签名体系须先卸载旧版（preferences 清空，服务地址重填一次）。升级前先递增 `versionCode`（当前 1000000）。

## 图标再生成

图标由项目 logo（`frontend/public/assistant_logo.png`）生成：前景 = 小黄鸭 65% 居中（保留贴纸描边），背景 = 品牌蓝 `#1A73E8`，启动图标同源合成。修改 logo 后重跑：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File mobile\harmony\tools\make_icons.ps1
```

## 功能清单（当前）

- 首启服务地址引导 + 本机持久化（错误卡片可改址）
- App 模式标记注入（`window.__GODUCK_APP__`，document-start 先行业务 bundle）：前端进入 App 展示面——Qwen 式会话排版（无头像/气泡顶满/无彩色边框）、会话阅读恒为简洁且无切换入口（工具链不平铺：运行时只显示当前环节及其引出的上一段思考 / 回复，回合结束后折叠为一行可展开的摘要）、智能体管理面只读
- 主题跟随系统（darkMode=Auto 透传 prefers-color-scheme + 壳层暗色资源；解决深色系统下上下端色差）
- 全屏 ArkWeb 加载平台入口，加载进度浮层（进度环 + 百分比）
- 主帧加载失败 → 错误卡片 + 一键重试 / 更改地址（弱网自恢复）
- nginx basic auth 凭据代答 + 本机持久化（ArkWeb 不跨请求缓存凭据，壳层对每个 401 挑战同步静默重放；冷启动免输入，凭据失效自动转对话框重新录入，换服务地址自动作废旧凭据）
- 附件上传（onShowFileSelector → 系统文档选择器，取消安全回传）
- 返回键：页面历史回退，无历史时双击退出（Toast 提示）
- ArkWeb DevTools 调试口常开（DevEco / hdc 可附加页面检查器）

## 真机验证清单（里程碑 3）

1. 首启配置：输入内网地址与 ddnsto 域名各验证一次（内外网各测一遍）
2. 登录（basic auth 对话框 → 平台登录页 → cookie 持久化，冷启动免登）
3. SSE 流式对话：打字机输出连续、息屏/切后台回来不断流（前端 Last-Event-ID 重挂）；**重点在 ddnsto 域名下复测**（隧道对长连接的中继表现）
4. 附件上传：会话内选择文件发送，解析与引用正常
5. 弱网重试：飞行模式开/关后点错误卡片重载

## 未做（后续迭代）

- 附件下载（onDownloadStart → 系统下载/分享）
- 多服务地址管理（当前：单地址 + 随时改址）
- 推送通知（需 AGC Push 服务）
