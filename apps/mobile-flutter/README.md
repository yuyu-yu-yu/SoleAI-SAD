# Mobile Flutter

该目录承载 Android Flutter 客户端。当前已经完成前端 MVP 首版演示链路，后端真实数据暂未接入。

## 当前状态

- 首页：极光动态背景、拍照检索、相册选择、自然语言输入、语音入口、右下角客服提示气泡。
- 拍照后：进入结果页，不在首页下方堆叠结果。
- 结果页：本地 demo 候选池、流式商品卡、多轮条件收敛、建议卡片、商品详情弹层、空结果降级提示。
- 数据来源：当前为本地 demo 数据，后续替换为后端接口。

详细进度见：

- `../../docs/13-项目进度跟踪.md`

## 本地运行

```powershell
Set-Location "D:\Selling-program\shopping-assistant\apps\mobile-flutter"
D:\dev\flutter\bin\flutter.bat pub get
D:\dev\flutter\bin\flutter.bat devices
D:\dev\flutter\bin\flutter.bat run
```

生成并安装 debug APK：

```powershell
D:\dev\flutter\bin\flutter.bat build apk --debug
D:\dev\android-sdk\platform-tools\adb.exe install -r build\app\outputs\flutter-apk\app-debug.apk
```

首版页面范围：

- 拍照/上传页
- 会话加载页
- 候选列表页
- 自然语言输入区
- 商品详情页
- 智能建议卡片

## 后端对接提醒

真机连接本地后端时，不要使用 `localhost`。请使用电脑在同一 Wi-Fi 下的局域网 IP：

```powershell
D:\dev\flutter\bin\flutter.bat run --dart-define=API_BASE_URL=http://你的电脑局域网IP:3000
```

后端完成后，前端优先按以下顺序替换本地 demo 数据：

1. 上传图片：`POST /api/v1/assets/images`
2. 创建会话：`POST /api/v1/sessions`
3. 获取候选：`GET /api/v1/sessions/{sessionId}/candidates`
4. 追加要求：`POST /api/v1/sessions/{sessionId}/turns`
5. 商品详情：`GET /api/v1/candidates/{candidateItemId}`
6. 智能建议：`GET /api/v1/sessions/{sessionId}/suggestions`
