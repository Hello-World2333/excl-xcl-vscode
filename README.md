# EXCL / XCL 语言工具（VS Code 插件）

面向 EXCL 与 XCL（兴语）语言的 Visual Studio Code 插件，版本 0.1.33。

## 功能

- **语法高亮与语言配置**：`.excl`、`.xcl` 文件高亮、括号配对、注释、代码片段；LSP 语义高亮加载 `data/words.json` 字库，按实际语法位置区分内置文字、类型、变量、参数、函数、修饰符与属性（例如 `number` 在类型位置是类型，在表达式字面量位置是内置文字，在对象字面量中是属性）。
- **LSP 语言服务**：
  - EXCL：调用 `@linyun-host/excl` 编译器做实时诊断（编译器支持 `CompileOptions.readFile`，LSP/预览优先读取编辑器内未保存内容；`require()` 模块返回类型从目标文件顶层 `return` 推导，支持多行对象表达式），补全相对路径的 `#include` / `require` 文件与目录，并把递归 `#include` 文件的顶层变量/函数/类型/宏合并进补全（error 阻断、warning 可配置，`=` 更新值并保持绑定类型，改绑类型使用 `:=` 遮蔽；支持 `name:Type:=expr` 带类型遮蔽、TS 风格自动类型收窄、`cast<T>(value)` 强制转换、`fn<T>` 泛型函数、`isAssignable<To From>()` 类型兼容检查、字面量类型、函数签名类型 `fn(...)->Ret`、`Record<K V>` 键值对象类型、参数化类型别名 `type<T U>(Body)("Name")`、递归/互递归类型、细粒度对象类型 `{a:number b:string}` 和修饰符枚举类型 `modifier` / `modifier<eq first>`，`typeof` 在细粒度对象/泛型中返回展开类型），补全内建函数/类型/当前文件符号/字库内置文字（变量/符号补全严格区分大小写，输入 `wi` 不会混入 `WIDTH`；光标位于 XCL 结构函数修饰符槽位时只提示该结构函数允许的修饰符，位于 `modifier<...>` 用户函数参数实参位置时提示枚举成员；输入 `$` 后提示带 `$` 的变量名，输入 `$obj.` 或 `$obj[]` / `$obj[""]` 后按推断/声明的对象类型提示字段/键名（`[` 会自动触发补全），支持中文等需要引号的字段名、别名、嵌套对象、`object` 类型变量、多行字面量、后续字段赋值、数组成员以及 `#include` / `require` 跨文件变量），悬停文档（字库文字显示中文释义），跳转定义（变量、函数、参数、类型别名、宏、`#include`/`require` 路径；支持跨 `#include` 文件与 `require()` 模块成员跳转），重命名（准备 + 全文件编辑），文件移动/重命名时通过 `workspace/willRenameFiles` 自动更新 `require(...)` 与 `#include "..."` 路径，文档符号，上下文感知语义高亮；跨 `require` 模块的诊断会发布并定位到原模块文件，`#include` 展开后的诊断会映射回原始文件与行号；最终 XCL 若无法被字库渲染也会作为诊断显示并定位回 EXCL 源码；诊断区分 `static`（语法/类型/静态检查）与 `runtime`（如当前输入触发的 `error()`），编辑器 Problems 只显示静态错误，实时预览会标注运行时错误；值位置的裸标识符只作为文字字面量（读取变量需写 `$name`），裸写已定义变量名不再输出 warning，仅在因此触发类型错误时于错误消息中提示 `（是否忘记 "$" ？）`；未调用函数体也在定义处做静态检查。
  - XCL：与 `@linyun-host/xcl` 渲染 CLI 相同的解析/展开/笔画上限诊断，补全结构函数、修饰符与词典文字，悬停显示词典释义，加载字库的语义高亮（区分内置文字、结构函数与修饰符）。
- **实时预览**：`EXCL / XCL: 打开实时预览` 打开侧边预览面板；默认跟随当前 `.excl`/`.xcl` 编辑器实时更新；点击预览工具栏的“固定”按钮可锁定当前文件，切换编辑器不影响预览目标，再次点击“已固定”取消固定并恢复跟随。EXCL 在内存中编译成 XCL 后直接用与 xcl CLI 相同的 renderer 渲染；编辑未保存的 `#include` / `require` 文件或磁盘文件变化时自动刷新预览。出错时显示诊断，同一文件保留上次有效画面并变暗（切换文件才清空）。支持缩放、诊断列表（跨文件错误显示所属文件名）、编译期 `print` 与 XCL 源码查看；工具栏“备注”开关（设置 `exclXcl.preview.showNotes`）会从 XWiki 拉取字形备注并绘制在字形下方。
- **换算器**：与 `linyun-xing-wiki` 的 `units / numeralDsl / unitSelection` 对齐的精确有理数换算，支持十进制/七进制、循环小数、兴人单位，实时渲染 XCL 字形，`Enter` 或按钮插入编辑器（替换选区）；`Enter` 插入后自动关闭面板。
- **代码格式化**：内置可配置的 EXCL / XCL 格式化器，默认接管 `excl` / `xcl` 的“格式化文档”（`Shift+Alt+F`），并支持保存时自动格式化。EXCL 格式化保留空白敏感的紧贴语法（`name:Type=value`、`$var`、调用/成员访问/索引/类型泛型）与宏键（如 `#define - line()`、`#define . |`）的相邻关系，不会把独立的 `$x []` 合并成下标；XCL 以 `line()` 为唯一语义换行，按配置行宽展开过长的结构调用。
- **XWiki 自造字搜索**：调用 linyun-xing-wiki 公开 API（默认 `https://ipv4.linyun.host:62343/proxy/linyun/xwiki/`），支持 `hybrid` / `literal` 检索和“仅看自造字/社区释义”，每个结果带 XCL 字形预览、释义、来源与插入/复制按钮；插入后自动关闭面板。

## 使用

```bash
npm install
npm run build
npm test
npm run vsix
```

生成的 VSIX 在仓库根目录：`excl-xcl-vscode-0.1.33.vsix`（实际文件名以 `vsce` 输出为准）。

在 VS Code 中“扩展 → 从 VSIX 安装…”选择该文件即可。

## 格式化

- 格式化文档：对 `.excl` / `.xcl` 文档执行“格式化文档”（默认快捷键 `Shift+Alt+F`，或命令面板 `Format Document`）。插件已把 `[excl]` / `[xcl]` 的 `editor.defaultFormatter` 默认设为 `linyun-host.excl-xcl-vscode`。
- 保存时格式化：开启设置 `exclXcl.format.onSave`，或使用 VS Code 原生 `editor.formatOnSave`（语言级或全局）；任一开启即可，二者都开启也不会重复改动（格式化是幂等的）。
- 命令行：`excl format <file> [-o output | --write]`，按 `.excl` / `.xcl` 扩展名推断语言，`--language excl|xcl` 可显式覆盖；选项与插件配置对应（`--indent N`、`--tabs`、`--print-width N`、`--no-space-inside-braces`、`--no-final-newline`、`--keep-trailing-whitespace`、`--max-blank-lines N`）。

## 命令与快捷键

三个入口同时注册在命令面板、编辑器右上角按钮、编辑器右键菜单和全局快捷键：

| 功能 | 命令 | 右上角图标 | Windows / Linux | macOS |
| --- | --- | --- | --- | --- |
| 实时预览 | `EXCL/XCL: 打开实时预览` | `$(preview)` | `Ctrl+Alt+V` | `Cmd+Alt+V` |
| 换算器 | `EXCL/XCL: 打开换算器` | `$(symbol-operator)` | `Ctrl+Alt+U` | `Cmd+Alt+U` |
| XWiki 字形搜索 | `EXCL/XCL: 搜索 XWiki 自造字` | `$(search)` | `Ctrl+Alt+F` | `Cmd+Alt+F` |

## 设置

- `exclXcl.diagnostics.enable`（默认 `true`）：启用/关闭实时诊断。
- `exclXcl.diagnostics.disableWarnings`（默认 `false`）：禁用 EXCL warning。
- `exclXcl.preview.showNotes`（默认 `false`）：在实时预览中启用 XWiki 字形备注；预览工具栏“备注”切换按钮会同步修改此设置。
- `exclXcl.xwikiApiBaseUrl`：XWiki 公开 API 基地址，默认生产地址。
- `exclXcl.format.enable`（默认 `true`）：启用/关闭格式化器（“格式化文档”和保存时格式化都受此开关控制）。
- `exclXcl.format.onSave`（默认 `false`）：保存 `.excl` / `.xcl` 时自动格式化（独立于 `editor.formatOnSave`）。
- `exclXcl.format.indentSize`（默认 `4`，范围 `1..16`）：缩进空格数（XCL 多行结构调用也使用该宽度）。
- `exclXcl.format.useTabs`（默认 `false`）：使用制表符缩进。
- `exclXcl.format.printWidth`（默认 `100`，`0` 表示不自动折行）：目标行宽；EXCL 只在括号/花括号内部的安全空白处分行，不拆分空白敏感紧贴记号。
- `exclXcl.format.spaceInsideBraces`（默认 `true`）：EXCL 单行花括号内加空格（`{ a=1 }`）；关闭后为 `{a=1}`。
- `exclXcl.format.finalNewline`（默认 `true`）：文件末尾保留换行。
- `exclXcl.format.trimTrailingWhitespace`（默认 `true`）：移除行尾空白。
- `exclXcl.format.maxBlankLines`（默认 `1`，`0` 删除空行）：最多保留的连续空行数。

## 目录

- `src/extension.ts`：插件入口，启动 LSP 客户端，管理实时预览、换算器、XWiki 搜索三个 webview。
- `src/server.ts`：LSP 服务端（诊断、补全、悬停、定义、重命名、文档符号）。
- `src/server/dslCompletion.ts`：XCL 补全上下文扫描（与 wiki 对齐）。
- `src/renderPreview.ts`：XCL 预览渲染（与 xcl CLI 的 `visualShape(sentence=true)` 对齐）。
- `src/vendor/excl/`、`src/vendor/xcl/`：编译器、格式化器和渲染器的只读内嵌副本。
- `src/webview/`：换算器/搜索 webview 与兴语换算逻辑（来自 `linyun-xing-wiki` 的只读副本）。
- `syntaxes/`、`snippets/`、`language-configuration.*.json`：语法高亮与编辑器配置。
- 搜索面板键盘操作：`Enter` 搜索，`↓`/`↑` 在结果间移动，卡片上按 `Enter` 直接插入 XCL，`Esc` 返回搜索框，`Home`/`End` 跳到首尾，`Ctrl/Cmd+K` 聚焦搜索框。
