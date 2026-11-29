# 材料装配工单的属性引用与变更扩散

属性的值是示例中列出的有限集合。inherit 从父实例提供，derive 从实际选择的部件回传。版本事件分开运行。无授权的显示名变化本身没有改写实际供应商。 oscillating 是独立的 portSupplier 替换目录，用于无一致装配的对照。

资料目录 inputs 包含 program.bom、variants.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
