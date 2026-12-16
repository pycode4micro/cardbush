---
name: xlsx
description: 可选的 Excel 表格分析、XLSX 报表设计、大表精度和公式审查指导。常规读写直接使用 plugin_xlsx_documents 工具。
license: Apache-2.0
conditional_reads:
  - references/design.md: 制作新工作簿、设计报告或改进表格可读性
  - references/large-data.md: 文件很大或涉及长编号与精度
  - references/workbooks.md: 检查公式和数据结果
---

# 电子表格

- [设计指导](references/design.md)涵盖数据表、分析模型、报告与仪表盘。普通数据修订沿用现有设计，打印交付还要检查分页。
- [大表与精度](references/large-data.md)涵盖流式处理、长编号、前导零与精度损失。保留用户指定的表名、格式和输入区域。
- [公式与数据核对](references/workbooks.md)涵盖引用范围、缓存和业务结果。空缓存不能当作零。复杂对象、宏、外部连接和签名需要单独确认能否保留。

交付文件并报告实际完成的检查。原有 [recalc.py](scripts/recalc.py) 仍供已有 Python/LibreOffice 环境使用，优先使用插件工具。打包版的脚本若位于 app.asar，先读取并复制到工作区再由外部 Python 执行。
