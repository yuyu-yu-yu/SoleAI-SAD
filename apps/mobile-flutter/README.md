# Mobile Flutter

该目录承载 Android Flutter 客户端。当前工作机未安装 Flutter CLI，因此本次先落业务源代码骨架、目录和 `pubspec.yaml`。

安装 Flutter 后，在本目录执行：

```powershell
flutter create --platforms android .
flutter run --dart-define=API_BASE_URL=http://10.0.2.2:3000
```

首版页面范围：

- 拍照/上传页
- 会话加载页
- 候选列表页
- 自然语言输入区
- 商品详情页
- 智能建议卡片
