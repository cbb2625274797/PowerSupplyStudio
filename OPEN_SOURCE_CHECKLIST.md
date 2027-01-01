# 开源前检查清单

检查日期：2027-01-02（Asia/Shanghai）。源码与依赖检查基线：`23ee921`。本次提交只补充许可证、文档与 license 元数据，未修改业务逻辑、依赖版本或打包行为。

**结论：原创项目内容的 Apache-2.0 声明已补齐，但不能宣布所有开源和二进制发布事项全部完成。** 这是一份有范围限制的工程检查记录，不是法律或安全认证。

## 已确认或已补齐

| 项目 | 结果与范围 |
| --- | --- |
| 默认分支 | 本机与 Gitea 使用 main，另保留迁移前 backup 快照 |
| 许可声明 | 新增官方原文 LICENSE、项目 NOTICE、第三方边界说明，并补充 npm / Cargo license 元数据 |
| 源码与产物隔离 | 基线 164 个跟踪文件，约 8.79 MiB；未发现安装包、视频、压缩包、构建缓存、运行日志或采集数据误提交 |
| 忽略规则 | 核对 Electron 依赖/输出、Rust target、录制、采集、日志、环境文件与快捷方式规则；没有已跟踪却被忽略的文件 |
| 常见凭据检查 | 扫描可达 Git 历史 1,039 个对象中的 737 个文本 blob，并检查当前源码。常见私钥、提供商令牌、带密码 URL 等模式未发现真实凭据；可疑私人路径为 Jane Doe 测试示例，当前 token 名称命中为 IPC 字符串。不代表不存在所有类型的秘密 |
| 提交身份 | Git 历史含作者姓名与邮箱；不在本文件复制私人邮箱。公开前由维护者确认愿意公开该身份 |
| SDK 文件一致性 | 仓库 DLL 与本地二次开发资料包 DLL 的 SHA-256 相同；不是来源真实性或授权证明 |
| 现有程序许可 | 当前 Windows 程序保留 Electron/Chromium 与 SDK 随附许可；不代表所有应用依赖通知已完整汇总 |
| Gitea 可见性 | 本机读取 API 确认 private=false、默认 main、Issues/PR 已启用。仅验证本机可匿名读取，不等于已验证互联网可达 |
| 贡献与安全说明 | 新增 CONTRIBUTING.md、SECURITY.md，不虚构邮箱或 GitHub 镜像 |

## 依赖公告：已发现待处理项

常规 `npm audit --package-lock-only --ignore-scripts` 因 ECONNRESET 未取得有效结果。随后通过 npm 官方 Bulk Advisory API 只读查询锁文件中的 437 个不同包名，再使用 npm 所附 semver 按锁定版本筛选，得到 7 个包名、90 条版本范围命中。

按公告严重性统计：critical=1, high=37, moderate=38, low=14。这是公告命中统计，**不是已证实可在本应用利用的漏洞数量**；应按操作系统、功能、调用和输入条件判断。构建工具风险也不等于用户运行时直接暴露。

| 包名 | 锁定版本 | 公告命中数 | 最高公告严重性 | 适用范围待核验 |
| --- | --- | --- | --- | --- |
| `minimatch` | `10.2.6, 9.0.9` | 2 | moderate | 主要属于构建/打包链，需核验调用条件 |
| `app-builder-lib` | `25.1.8` | 1 | high | 主要属于构建/打包链，需核验调用条件 |
| `builder-util-runtime` | `9.2.10` | 1 | high | 主要属于构建/打包链，需核验调用条件 |
| `glob` | `10.5.0` | 3 | moderate | 主要属于构建/打包链，需核验调用条件 |
| `electron` | `34.5.8` | 46 | high | 桌面运行时，需核验 Windows 和实际功能条件 |
| `extract-zip` | `2.0.1` | 2 | high | 主要属于构建/打包链，需核验调用条件 |
| `tar` | `6.2.1` | 35 | critical | 主要属于构建/打包链，需核验调用条件 |

代表性公告：
- `minimatch`：[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)
- `app-builder-lib`：[GHSA-7g7r-gx96-252g](https://github.com/advisories/GHSA-7g7r-gx96-252g)
- `builder-util-runtime`：[GHSA-p2f4-r6v6-j797](https://github.com/advisories/GHSA-p2f4-r6v6-j797)
- `glob`：[GHSA-ph72-6qx5-m2gq](https://github.com/advisories/GHSA-ph72-6qx5-m2gq)
- `electron`：[GHSA-532v-xpq5-8h95](https://github.com/advisories/GHSA-532v-xpq5-8h95)
- `extract-zip`：[GHSA-jmr9-qjv8-65gv](https://github.com/advisories/GHSA-jmr9-qjv8-65gv)
- `tar`：[GHSA-23hp-3jrh-7fpw](https://github.com/advisories/GHSA-23hp-3jrh-7fpw)

本次没有执行 audit fix、强制覆盖或依赖升级。升级可能影响 Electron、SDK、IPC、安全设置和打包兼容性，应另行选择适用版本并验证。Rust 专项漏洞审计尚未完成；本机没有可直接调用的 cargo-audit/cargo-deny，不记为通过。

## 仍需完成，不得勾选为通过

1. **SDK 来源与授权。** 维护者无法确认 DLL 是自行开发、原厂还是第三方。尚未取得确定适用于其自有代码的完整许可原文。该 DLL 未签名；未签名既不能证明身份，也不单独证明它不安全。应查到原始发布说明、权利人许可、可验证的源码或书面依据，再确认是否可随仓库/安装包再分发。详见 THIRD_PARTY_NOTICES.md。
2. **依赖安全修复。** 对上表逐条判断可达性，选择修复版本并更新锁文件后重新审查。不能因为依赖都放在 devDependencies 就忽略发行物内嵌的 Electron/React 等组件。
3. **发行包完整许可清单。** 现有封存安装包不会自动获得本次新增的 LICENSE/NOTICE。后续发布需按实际分发组件把适用的项目及第三方版权/许可/通知纳入安装版和便携版并核对；当前 Rust 许可元数据也未全部收集。
4. **私密安全报告渠道。** 维护者选择暂不公开邮箱；当前 Issues 只是初始联系入口，尚未设置私密报告渠道。不要公开敏感漏洞细节，也不承诺尚不存在的响应 SLA。
5. **公网入口和传输。** 当前 Git 远端使用 HTTP 和内网地址；本次只验证本机访问。对外入口、HTTPS、匿名克隆/下载及权限仍需从外部环境核实；README 不公开内网地址或编造链接。
6. **构建与发行验证。** README 有锁定依赖的构建命令；本次按维护者要求不运行测试、不安装开发依赖、不重建、不连接设备。不能承诺干净机器可复现或真机验收通过；自动 CI 尚未配置。
7. **旧源码精简（非开源阻断项）。** 仍保留未在当前发布链使用的 rust/replay 与独立 Python API 工具；本次只更新声明，不删除源码。可另行精简，不将它们当作敏感信息泄露。

## 发布建议

明确原创代码和第三方文件的授权范围。SDK 的授权依据未确认前，应先决定如何处理仓库内已有 DLL，不把它当作随 Apache-2.0 自动授权的原创文件；无法确认再分发权利时，不以本项目许可证作为分发该 DLL 的依据。依赖风险解决前，也不把旧安装包宣传为“全部授权与安全检查通过”的正式发行。

许可证不能替代来源证明，写文档不能修复漏洞。本次不删除 DLL、不清理 Git 历史、不自动升级依赖；这些操作需另行处理。

参考：[Apache 许可 FAQ](https://www.apache.org/foundation/license-faq)、[npm audit 官方说明](https://docs.npmjs.com/cli/commands/npm-audit)。
