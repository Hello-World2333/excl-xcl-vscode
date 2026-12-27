# Changelog

## 0.1.2

- 实时预览默认字形尺寸从 192px 调整为 72px（与 XWiki 预览尺度对齐），打开面板不再默认过大。
- 换算器按 Enter 插入 XCL 后自动关闭面板；点击按钮插入仍保留面板以便连续换算。
- 重构 XWiki 自造字搜索的纯键盘体验：输入框 Enter 搜索、↑/↓ 选中结果、Enter 直接插入 XCL、Esc 返回搜索框、Home/End 跳转首尾、Ctrl/Cmd+K 聚焦搜索；结果卡片支持 Tab 聚焦与清晰选中态，切换检索模式或筛选后自动重新搜索。

## 0.1.1

- 三个工具入口同时注册编辑器右上角按钮（`editor/title`）与全局快捷键：预览 `Ctrl+Alt+V`、换算器 `Ctrl+Alt+U`、XWiki 搜索 `Ctrl+Alt+F`。
- 修正命令标题与分类重复的问题；换算器与 XWiki 搜索不再限制在 EXCL/XCL 编辑器中才可打开和插入。
- 修复语法高亮只看关键词的问题：新增 LSP 语义高亮，加载 `data/words.json` 字库并按词法/语法上下文分类；`number`/`word` 等只在类型标注位置显示为类型，在表达式和对象中按内置文字/属性显示，修饰符仅在结构函数参数位置高亮。
- EXCL 补全与悬停接入字库内置文字；收紧 TextMate 语法规则作为无语义 Token 时的兜底。

## 0.1.0

- 初始版本：EXCL / XCL 的 TextMate 语法高亮、语言配置与代码片段。
- 内置 LSP：EXCL 编译诊断、XCL 解析/渲染诊断、补全、悬停、跳转定义、重命名、文档符号。
- 新增实时预览 webview：实时跟随 EXCL/XCL 编辑器，EXCL 编译后渲染、XCL 直接渲染，显示诊断/print/源码并支持缩放。
- 新增换算器 webview（十进制/七进制、循环小数、兴人单位与 XCL 字形预览）。
- 新增 XWiki 自造字搜索 webview（调用 linyun-xing-wiki 公开 API，支持 hybrid/literal 与仅看社区释义）。
