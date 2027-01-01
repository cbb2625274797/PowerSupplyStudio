# 第三方组件与授权范围

本文件区分项目原创内容和第三方内容，不替代各组件许可证原文，也不表示所有依赖已完成法律审查。

## 项目原创内容

除标注为第三方或另有许可的文件外，本项目有权许可的原创源码、文档和原创应用资源采用根目录 [LICENSE](LICENSE) 中的 Apache-2.0；项目归属见 [NOTICE](NOTICE)。第三方代码、库、字体和素材继续适用各自许可。仓库外宣传视频、配音、封面和原素材不因本声明而自动获 Apache-2.0 授权。本声明不主张第三方商标权或厂商背书，也不增加 Apache-2.0 之外对原创代码使用的限制。

## DP200 通信 SDK：授权范围尚待确认

| 项目 | 已核实的信息 |
| --- | --- |
| 仓库文件 | `native/AtkDpNative.dll` |
| 本地来源线索 | DP200 Windows x64 二次开发资料包中的同名 DLL，二者 SHA-256 相同 |
| SHA-256 | `72668cbd1c0faf6067aab3626d0cd1c2c761d612a08a30412c160d71de5075a5` |
| 文件自报产品版本 | `1.1.0+043ac8af6f07655d4d7a6ea92e05b18a2bcf2043` |
| 首次纳入本仓库 | 提交 `6490965`，2026-12-26 |
| 授权状态 | **尚未确认 SDK 自身权利人、完整许可与再分发范围；不按本项目 Apache-2.0 重新授权** |

维护者目前不能确认 DLL 是否来自原厂、第三方或自行开发。版本字段、资料包名称和 AI 开发过程都不是授权证明；本次公开检索也未取得能确定适用于此 DLL 的许可原文。不能据此断言它禁止分发，同样不能声称已取得完整许可。需继续查找原始发布页、权利人说明、可验证的源码来源或书面授权。

SDK 随包材料要求分发时保留许可和第三方声明。现存材料包括：

- [.NET MIT 许可](native/licenses/dotnet-LICENSE.txt)。
- [.NET 第三方声明](native/licenses/dotnet-THIRD-PARTY-NOTICES.txt)。
- [HidSharp Apache-2.0 许可及版权声明](native/licenses/HidSharp-LICENSE.txt)。

这些材料仅适用于相应组件，不能自动替代 SDK 自有代码的授权。公开分发含此 DLL 的二进制包前，应确认相应再分发权利并保存依据；无法确认时，不应以本项目 LICENSE 作为分发该 DLL 的依据。本次不删除或替换 DLL，不改写原许可。

## JavaScript / Electron 依赖

以下为当前直接依赖的锁定版本及锁文件声明的许可；不是完整发行包授权清单。精确依赖见 `electron/package-lock.json`。

| 组件 | 锁定版本 | 声明许可 |
| --- | --- | --- |
| `@types/node` | `22.20.8` | `MIT` |
| `@types/react` | `18.3.33` | `MIT` |
| `@types/react-dom` | `18.3.7` | `MIT` |
| `@vitejs/plugin-react` | `4.7.0` | `MIT` |
| `electron` | `34.5.8` | `MIT` |
| `electron-builder` | `25.1.8` | `MIT` |
| `electron-vite` | `3.1.0` | `MIT` |
| `lucide-react` | `0.468.0` | `ISC` |
| `react` | `18.3.1` | `MIT` |
| `react-dom` | `18.3.1` | `MIT` |
| `typescript` | `5.9.3` | `Apache-2.0` |
| `vite` | `6.4.6` | `MIT` |

React、React DOM、Lucide 等可能进入渲染产物；被列入 devDependencies 不代表发行物没有这些代码，不能只做 `--omit=dev` 检查。当前 Windows 程序保留 Electron 的 `LICENSE.electron.txt`、`LICENSES.chromium.html` 和 SDK 三份许可。这些文件不能自动替代应用自身、React/Lucide 或 Rust 所有依赖的通知；每次正式发布仍需按实际打包内容补齐适用版权与许可全文。

## Rust 依赖

`rust/host/Cargo.lock` 与 `rust/cli/Cargo.lock` 固定当前宿主和 CLI 依赖。`rust/replay/` 是不在当前发布链中的旧模块。

本次在 Rust 锁文件中识别到 84 个不同的 registry 包版本，本地缓存可核对其中 58 个的 Cargo 许可元数据，26 个缺少本地源码元数据。这不代表后者没有许可，也不代表前者已完成全文审查。正式发布应按目标平台和实际编译依赖核对、汇总适用许可及通知，不能把所有依赖一概声明为 Apache-2.0。

## 发布和维护

保留 LICENSE、NOTICE、本文件和适用的第三方版权/许可/通知；新增或升级依赖时同步检查来源、授权与安全公告。未完成项见 [开源检查清单](OPEN_SOURCE_CHECKLIST.md)。

参考：[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)、[Apache 许可 FAQ](https://www.apache.org/foundation/license-faq)。
