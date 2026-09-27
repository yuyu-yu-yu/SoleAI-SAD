import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:ui';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart';

import 'core/api/api_client.dart';
import 'core/images/recognition_image_compressor.dart';

const apiBaseUrl = String.fromEnvironment(
  'API_BASE_URL',
  defaultValue: 'http://10.0.2.2:3000',
);
const backendEnabled = bool.fromEnvironment('ENABLE_BACKEND');

const voiceChannel = MethodChannel('shopping_assistant/voice');
const locationChannel = MethodChannel('shopping_assistant/location');

final requirementSubmitter = RequirementSubmitter(
  apiBaseUrl: apiBaseUrl,
  backendEnabled: backendEnabled,
);

class RequirementSubmitter {
  RequirementSubmitter({
    required this.apiBaseUrl,
    required this.backendEnabled,
  }) : _api = ShoppingApiClient(baseUrl: apiBaseUrl);

  final String apiBaseUrl;
  final bool backendEnabled;
  final ShoppingApiClient _api;

  Future<List<DemoCandidate>?> submitInitialRequirement(String text) async {
    debugPrint('submit initial requirement to $apiBaseUrl: $text');
    if (!backendEnabled) return null;
    try {
      final candidates = await _api.searchShoesByText(text);
      return _toDemoCandidates(candidates);
    } catch (error) {
      debugPrint('text search fallback to local demo: $error');
      return null;
    }
  }

  Future<RemoteSessionDraft?> createSessionFromImage({
    required File imageFile,
    required ImageSource source,
  }) async {
    if (!backendEnabled) return null;
    try {
      final asset = await _api.uploadImage(
        imageFile: imageFile,
        sourceType: source == ImageSource.camera ? 'camera' : 'album',
      );
      final session = await _api.createSession(assetId: asset.assetId);
      if (session.sessionId.isEmpty) return null;
      final candidates = await _api.getCandidates(session.sessionId);
      return RemoteSessionDraft(
        sessionId: session.sessionId,
        candidates: _toDemoCandidates(candidates.items),
      );
    } catch (error) {
      debugPrint('image session fallback to local demo: $error');
      return null;
    }
  }

  Future<List<DemoCandidate>?> submitSessionTurn({
    required String sessionId,
    required String text,
  }) async {
    debugPrint('submit session turn $sessionId to $apiBaseUrl: $text');
    if (!backendEnabled || sessionId.startsWith('LOCAL-')) return null;
    try {
      final candidates = await _api.submitTurn(
        sessionId: sessionId,
        message: text,
      );
      return _toDemoCandidates(candidates.items);
    } catch (error) {
      debugPrint('turn fallback to local refine: $error');
      return null;
    }
  }

  Future<List<DemoCandidate>?> submitVoiceSearch(String text) async {
    debugPrint('submit voice search to $apiBaseUrl: $text');
    return submitInitialRequirement(text);
  }

  Future<String> submitAssistantQuestion(String question) async {
    // TODO: Replace with an app-help LLM endpoint.
    debugPrint('submit assistant question to $apiBaseUrl: $question');
    return '我先按本地说明回答：你可以拍照检索，也可以直接说出商品样貌、型号和预算来搜索。';
  }

  Future<void> saveShoeSizePreference(String shoeSize) async {
    debugPrint('save shoe size preference to $apiBaseUrl: $shoeSize');
    if (!backendEnabled) return;
    try {
      await _api.saveShoeSizePreference(shoeSize: shoeSize);
    } catch (error) {
      debugPrint('shoe size preference save failed: $error');
    }
  }

  List<DemoCandidate> _toDemoCandidates(List<BackendCandidateItem> items) {
    const accents = [
      Color(0xFF8BFFD9),
      Color(0xFF9DBBFF),
      Color(0xFFFFC2CA),
      Color(0xFFFFD37B),
      Color(0xFFFFA4D3),
    ];

    return [
      for (var index = 0; index < items.length; index += 1)
        _toDemoCandidate(items[index], accents[index % accents.length]),
    ];
  }

  DemoCandidate _toDemoCandidate(BackendCandidateItem item, Color accent) {
    final matchScore = _scoreFromSummary(item.matchSummary);
    final commerceMeta = item.commerceMeta;
    final rating =
        _ratingFromCommerce(commerceMeta) ?? _ratingFromScore(matchScore);
    final deliveryDays = _deliveryDaysFromCommerce(commerceMeta);
    final material = item.normalizedAttributes['material']?.toString() ??
        item.normalizedAttributes['upperMaterial']?.toString() ??
        item.normalizedAttributes['shoeType']?.toString() ??
        '材质待确认';
    final reason = item.recommendationReason.isNotEmpty
        ? item.recommendationReason.first
        : '后端候选';
    final decisionTags = item.decisionTags.isNotEmpty
        ? item.decisionTags
        : [
            if (item.stockStatus == 'in_stock') '有货',
            '匹配 ${(matchScore * 100).round()}%',
          ];

    return DemoCandidate(
      candidateItemId: item.candidateItemId,
      title: item.title,
      platform: item.platformName,
      amount: item.amount,
      brand: item.normalizedAttributes['brand']?.toString(),
      shopName: item.shopName,
      shopType: item.shopType,
      imageUrl: item.coverImageUrl,
      productUrl: item.productUrl,
      stockStatus: _stockStatusFromBackend(item.stockStatus),
      reason: reason,
      matchScore: matchScore,
      rating: rating,
      material: material,
      materialScore: (matchScore * 85 + 8).clamp(60, 96),
      breathabilityScore: 76,
      dailyScore: (matchScore * 80 + 12).clamp(58, 95),
      deliveryDaysOverride: deliveryDays,
      decisionTags: decisionTags,
      detailBullets: _detailBullets(item, matchScore),
      accentColor: accent,
    );
  }

  List<String> _detailBullets(BackendCandidateItem item, double matchScore) {
    final support = item.decisionSupport;
    return [
      if (item.recommendationReason.isNotEmpty) item.recommendationReason.first,
      if (support['priceConclusion'] != null)
        support['priceConclusion'].toString()
      else
        '后端返回价格 ${item.amount.toStringAsFixed(0)} ${item.currency}。',
      if (support['stockConclusion'] != null)
        support['stockConclusion'].toString()
      else
        '匹配度约 ${(matchScore * 100).round()}%，库存状态为 ${item.stockStatus}。',
    ];
  }

  StockStatus _stockStatusFromBackend(String value) {
    return switch (value) {
      'in_stock' => StockStatus.inStock,
      'out_of_stock' => StockStatus.outOfStock,
      _ => StockStatus.unknown,
    };
  }

  double _scoreFromSummary(Map<String, dynamic> summary) {
    final raw = summary['visualMatchConfidence'] ??
        summary['annScore'] ??
        summary['score'] ??
        summary['matchScore'];
    if (raw is num) return raw.toDouble().clamp(0, 1);
    if (raw is String) return (double.tryParse(raw) ?? 0.82).clamp(0, 1);
    return 0.82;
  }

  double _ratingFromScore(double score) {
    return (3.8 + score.clamp(0, 1) * 1.1).clamp(3.8, 4.9);
  }

  double? _ratingFromCommerce(Map<String, dynamic> commerceMeta) {
    final rating = _asNestedMap(commerceMeta, 'rating')['overall'];
    if (rating is num) return rating.toDouble().clamp(0, 5).toDouble();
    if (rating is String) {
      return double.tryParse(rating)?.clamp(0, 5).toDouble();
    }
    return null;
  }

  int? _deliveryDaysFromCommerce(Map<String, dynamic> commerceMeta) {
    final deliveryDays = _asNestedMap(commerceMeta, 'delivery')['deliveryDays'];
    if (deliveryDays is num) return deliveryDays.round();
    if (deliveryDays is String) return int.tryParse(deliveryDays);
    return null;
  }

  Map<String, dynamic> _asNestedMap(Map<String, dynamic> source, String key) {
    final value = source[key];
    if (value is Map<String, dynamic>) return value;
    if (value is Map) {
      return value.map((key, item) => MapEntry(key.toString(), item));
    }
    return const {};
  }
}

class RemoteSessionDraft {
  const RemoteSessionDraft({
    required this.sessionId,
    required this.candidates,
  });

  final String sessionId;
  final List<DemoCandidate> candidates;
}

class UserPreferenceMemory {
  static String? shoeSize;
}

enum CandidateSortMode {
  match('相似度', Icons.verified_rounded),
  price('低价', Icons.currency_yen_rounded),
  priceHigh('高价', Icons.north_rounded),
  rating('好评', Icons.star_rounded),
  delivery('送达', Icons.local_shipping_rounded);

  const CandidateSortMode(this.label, this.icon);

  final String label;
  final IconData icon;
}

String platformDisplayName(String platform) {
  final normalized = platform.trim().toLowerCase();
  if (normalized.contains('taobao')) return '淘宝';
  if (normalized.contains('tmall')) return '天猫';
  if (normalized.contains('dewu')) return '得物';
  if (normalized.contains('jd')) return '京东';
  if (normalized.contains('pdd')) return '拼多多';
  if (normalized.contains('douyin')) return '抖音';
  if (normalized.contains('mock_platform_a') || platform.contains('平台 A')) {
    return '淘宝';
  }
  if (normalized.contains('mock_platform_b') || platform.contains('平台 B')) {
    return '得物';
  }
  if (normalized.contains('mock_platform_c') || platform.contains('平台 C')) {
    return '京东';
  }
  return platform.isEmpty ? '平台' : platform;
}

Color platformAccentColor(String platform) {
  return switch (platformDisplayName(platform)) {
    '淘宝' => const Color(0xFFFFB35C),
    '天猫' => const Color(0xFFFF6E8A),
    '得物' => const Color(0xFF8BFFD9),
    '京东' => const Color(0xFFFFD37B),
    '拼多多' => const Color(0xFFFF8FB8),
    '抖音' => const Color(0xFF8EA7FF),
    _ => const Color(0xFFE9D4FF),
  };
}

String platformLogoText(String platform) {
  return switch (platformDisplayName(platform)) {
    '淘宝' => '淘',
    '天猫' => '猫',
    '得物' => '得',
    '京东' => '京',
    '拼多多' => '拼',
    '抖音' => '抖',
    _ => '商',
  };
}

Color platformLogoBackground(String platform) {
  return switch (platformDisplayName(platform)) {
    '淘宝' => const Color(0xFFFF6A00),
    '天猫' => const Color(0xFFE60012),
    '得物' => const Color(0xFF111827),
    '京东' => const Color(0xFFE1251B),
    '拼多多' => const Color(0xFFE02E24),
    '抖音' => const Color(0xFF101014),
    _ => const Color(0xFF5B5AF7),
  };
}

void main() {
  runApp(const ShoppingAssistantApp());
}

class ShoppingAssistantApp extends StatelessWidget {
  const ShoppingAssistantApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      title: '智能比价助手',
      theme: ThemeData(
        brightness: Brightness.dark,
        fontFamily: 'sans',
        useMaterial3: true,
        colorScheme: ColorScheme.fromSeed(
          seedColor: const Color(0xFF56E8D6),
          brightness: Brightness.dark,
        ),
      ),
      home: const AuroraHomePage(),
    );
  }
}

class AuroraHomePage extends StatefulWidget {
  const AuroraHomePage({super.key});

  @override
  State<AuroraHomePage> createState() => _AuroraHomePageState();
}

class _AuroraHomePageState extends State<AuroraHomePage> {
  final _picker = ImagePicker();
  final _promptController = TextEditingController();
  final _promptFocusNode = FocusNode();
  final _tips = const [
    '可以直接说出预算、尺码和想要的风格。',
    '拍参考图、上传图片、语音描述都能开始搜索。',
    '想收敛结果时，继续补充一句要求就行。',
    '首版先聚焦鞋类识别、候选商品和对比决策。',
  ];

  Timer? _tipTimer;
  int _tipIndex = 0;
  bool _isPicking = false;
  bool _isListening = false;
  bool _isLocating = false;
  String _cityLabel = '定位';
  double _assistantBottomOffset = 106;

  @override
  void initState() {
    super.initState();
    _tipTimer = Timer.periodic(const Duration(seconds: 6), (_) {
      if (!mounted) return;
      setState(() => _tipIndex = (_tipIndex + 1) % _tips.length);
    });
    unawaited(_loadCurrentCity(silent: true));
  }

  @override
  void dispose() {
    _tipTimer?.cancel();
    _promptController.dispose();
    _promptFocusNode.dispose();
    super.dispose();
  }

  Future<String?> _listenForVoiceText() async {
    if (_isListening) return null;

    setState(() => _isListening = true);
    try {
      await voiceChannel.invokeMethod<bool>('ensurePermission');
      final spokenText = await voiceChannel.invokeMethod<String>('listen');
      if (!mounted) return null;
      final text = spokenText?.trim();
      if (text == null || text.isEmpty) {
        _showVoiceMessage('没有听到内容，可以直接输入。');
        return null;
      }
      return text;
    } on PlatformException catch (error) {
      if (!mounted) return null;
      _showVoiceMessage(error.message ?? '暂时无法使用语音输入。');
      return null;
    } on MissingPluginException {
      if (!mounted) return null;
      _showVoiceMessage('当前平台暂不支持语音输入，可以先手动输入。');
      return null;
    } finally {
      if (mounted) setState(() => _isListening = false);
    }
  }

  Future<void> _startVoiceSearch() async {
    final text = await _listenForVoiceText();
    if (!mounted || text == null) return;
    _promptController.text = text;
    _promptController.selection = TextSelection.collapsed(offset: text.length);
    final remoteCandidates = requirementSubmitter.submitVoiceSearch(text);
    if (!mounted) return;
    _showVoiceMessage('正在按语音描述搜索。');
    await _openResultsWithLoading(
      ResultsPage(
        imageFile: null,
        initialPrompt: text,
        pendingRemoteCandidates: remoteCandidates,
      ),
    );
  }

  Future<void> _submitInitialRequirement() async {
    final prompt = _promptController.text.trim();
    if (prompt.isEmpty) {
      _showVoiceMessage('先输入一句想找的商品或要求。');
      return;
    }
    FocusScope.of(context).unfocus();
    final remoteCandidates = requirementSubmitter.submitInitialRequirement(
      prompt,
    );
    if (!mounted) return;
    await _openResultsWithLoading(
      ResultsPage(
        imageFile: null,
        initialPrompt: prompt,
        pendingRemoteCandidates: remoteCandidates,
      ),
    );
  }

  Future<void> _openResultsWithLoading(Widget resultPage) async {
    await Navigator.of(context).push(
      PageRouteBuilder<void>(
        transitionDuration: const Duration(milliseconds: 360),
        pageBuilder: (_, animation, __) => FadeTransition(
          opacity: animation,
          child: SearchTransitionPage(nextPage: resultPage),
        ),
      ),
    );
  }

  void _startNewChat() {
    _promptController.clear();
    _promptFocusNode.requestFocus();
  }

  void _openAssistantHelp() {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (context) => const AssistantHelpSheet(),
    );
  }

  Future<void> _loadCurrentCity({bool silent = false}) async {
    if (_isLocating) return;
    setState(() => _isLocating = true);
    try {
      final city = await locationChannel.invokeMethod<String>('currentCity');
      if (!mounted) return;
      final normalized = city?.trim();
      setState(() {
        _cityLabel =
            normalized == null || normalized.isEmpty ? '未知城市' : normalized;
      });
    } on PlatformException catch (error) {
      if (!mounted) return;
      setState(() => _cityLabel = '定位');
      if (!silent) _showVoiceMessage(error.message ?? '暂时无法获取定位。');
    } on MissingPluginException {
      if (!mounted) return;
      setState(() => _cityLabel = '定位');
      if (!silent) _showVoiceMessage('当前平台暂不支持定位。');
    } finally {
      if (mounted) setState(() => _isLocating = false);
    }
  }

  void _showVoiceMessage(String message) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          behavior: SnackBarBehavior.floating,
          duration: const Duration(seconds: 2),
        ),
      );
  }

  Future<void> _chooseImageSource() async {
    if (_isPicking) return;
    final source = await showModalBottomSheet<ImageSource>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (context) => const ImageSourceChooserSheet(),
    );
    if (!mounted || source == null) return;
    await _pickImage(source);
  }

  void _moveAssistantBubble(DragUpdateDetails details) {
    final screenHeight = MediaQuery.sizeOf(context).height;
    final safeTop = MediaQuery.paddingOf(context).top;
    final maxBottom = max(180.0, screenHeight - safeTop - 150.0);
    setState(() {
      _assistantBottomOffset = (_assistantBottomOffset - details.delta.dy)
          .clamp(28.0, maxBottom)
          .toDouble();
    });
  }

  Future<void> _pickImage(ImageSource source) async {
    if (_isPicking) return;
    setState(() => _isPicking = true);
    try {
      final picked = await _picker.pickImage(
        source: source,
        maxWidth: 1600,
        imageQuality: 78,
      );
      if (!mounted || picked == null) return;

      final selection =
          await Navigator.of(context).push<RecognitionImageSelection>(
        PageRouteBuilder<RecognitionImageSelection>(
          transitionDuration: const Duration(milliseconds: 280),
          pageBuilder: (_, animation, __) => FadeTransition(
            opacity: animation,
            child: ProductSubjectSelectionPage(imageFile: File(picked.path)),
          ),
        ),
      );
      if (!mounted || selection == null) return;

      final croppedSubject = await RecognitionImageCropper.cropToSelection(
        source: File(picked.path),
        selection: selection,
      );
      final compressedImage = await RecognitionImageCompressor.compress(
        croppedSubject,
      );
      debugPrint(
        'recognition image ${compressedImage.originalBytes} -> '
        '${compressedImage.compressedBytes} bytes, '
        'edge=${compressedImage.targetLongEdge}, '
        'quality=${compressedImage.quality}, '
        'fallback=${compressedImage.usedFallback}',
      );
      final imageFile = compressedImage.file;
      final remoteSession = requirementSubmitter.createSessionFromImage(
        imageFile: imageFile,
        source: source,
      );
      if (!mounted) return;

      await _openResultsWithLoading(
        ResultsPage(
          imageFile: imageFile,
          initialPrompt: _promptController.text.trim(),
          pendingRemoteSession: remoteSession,
        ),
      );
    } finally {
      if (mounted) setState(() => _isPicking = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      resizeToAvoidBottomInset: true,
      drawerScrimColor: Colors.black.withValues(alpha: 0.50),
      drawer: HomeHistoryDrawer(onNewChat: _startNewChat),
      body: Stack(
        children: [
          const Positioned.fill(child: AnimatedAuroraBackdrop(intense: true)),
          SafeArea(
            child: LayoutBuilder(
              builder: (context, constraints) {
                final pageHeight = max(constraints.maxHeight, 650.0);
                return SingleChildScrollView(
                  keyboardDismissBehavior:
                      ScrollViewKeyboardDismissBehavior.onDrag,
                  padding: const EdgeInsets.fromLTRB(18, 12, 18, 24),
                  child: SizedBox(
                    height: pageHeight - 36,
                    child: Column(
                      children: [
                        Builder(
                          builder: (context) => HomeTopBar(
                            onMenuPressed: () =>
                                Scaffold.of(context).openDrawer(),
                            cityLabel: _cityLabel,
                            isLocating: _isLocating,
                            onLocationPressed: () => _loadCurrentCity(),
                          ),
                        ),
                        const Spacer(flex: 2),
                        const HomeHeroPrompt(),
                        const Spacer(flex: 2),
                        HomeSearchDock(
                          controller: _promptController,
                          focusNode: _promptFocusNode,
                          isListening: _isListening,
                          isPicking: _isPicking,
                          onSubmit: _submitInitialRequirement,
                          onCameraPressed: _chooseImageSource,
                          onVoicePressed: _startVoiceSearch,
                        ),
                        const Spacer(),
                      ],
                    ),
                  ),
                );
              },
            ),
          ),
          Positioned(
            right: 16,
            bottom: _assistantBottomOffset,
            child: SafeArea(
              top: false,
              child: GestureDetector(
                behavior: HitTestBehavior.translucent,
                onVerticalDragUpdate: _moveAssistantBubble,
                child: AssistantBubble(
                  message: _tips[_tipIndex],
                  onAssistantTap: _openAssistantHelp,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class SearchTransitionPage extends StatefulWidget {
  const SearchTransitionPage({
    required this.nextPage,
    super.key,
  });

  final Widget nextPage;

  @override
  State<SearchTransitionPage> createState() => _SearchTransitionPageState();
}

class _SearchTransitionPageState extends State<SearchTransitionPage>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1050),
    )..forward();
    unawaited(_goNext());
  }

  Future<void> _goNext() async {
    await Future<void>.delayed(const Duration(milliseconds: 960));
    if (!mounted) return;
    await Navigator.of(context).pushReplacement(
      PageRouteBuilder<void>(
        transitionDuration: const Duration(milliseconds: 320),
        pageBuilder: (_, animation, __) => FadeTransition(
          opacity: animation,
          child: widget.nextPage,
        ),
      ),
    );
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: AnimatedBuilder(
        animation: _controller,
        builder: (context, _) {
          return Stack(
            children: [
              Positioned.fill(
                child: CustomPaint(
                  painter: SearchTransitionPainter(
                    progress: Curves.easeInOut.transform(_controller.value),
                  ),
                ),
              ),
              SafeArea(
                child: Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const BrandMark(size: 78, radius: 24),
                      const SizedBox(height: 24),
                      const Text(
                        '正在生成候选池',
                        style: TextStyle(
                          color: Colors.white,
                          fontSize: 22,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                      const SizedBox(height: 8),
                      Text(
                        '从黑夜检索到黎明结果',
                        style: TextStyle(
                          color: Colors.white.withValues(alpha: 0.68),
                          fontSize: 13,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 28),
                      SizedBox(
                        width: 172,
                        child: ClipRRect(
                          borderRadius: BorderRadius.circular(999),
                          child: LinearProgressIndicator(
                            value: _controller.value,
                            minHeight: 5,
                            backgroundColor:
                                Colors.white.withValues(alpha: 0.10),
                            valueColor: const AlwaysStoppedAnimation<Color>(
                              Color(0xFFFFD18A),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          );
        },
      ),
    );
  }
}

class SearchTransitionPainter extends CustomPainter {
  SearchTransitionPainter({required this.progress});

  final double progress;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final sky = Paint()
      ..shader = LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [
          Color.lerp(
              const Color(0xFF01020A), const Color(0xFF201B3D), progress)!,
          Color.lerp(
              const Color(0xFF07061A), const Color(0xFF5C4B79), progress)!,
          Color.lerp(
              const Color(0xFF11102E), const Color(0xFFFFB46F), progress)!,
          Color.lerp(
              const Color(0xFF000105), const Color(0xFFFFE2B9), progress)!,
        ],
        stops: const [0, 0.42, 0.76, 1],
      ).createShader(rect);
    canvas.drawRect(rect, sky);

    final gridPaint = Paint();
    for (var x = 7.0; x < size.width; x += 14) {
      for (var y = 8.0; y < size.height * 0.72; y += 14) {
        final fade = (1 - progress * 0.65).clamp(0.0, 1.0);
        gridPaint.color = Colors.white.withValues(alpha: 0.08 * fade);
        canvas.drawCircle(Offset(x, y), 0.62, gridPaint);
      }
    }

    final sunCenter = Offset(size.width * 0.50, size.height * 0.84);
    canvas.drawCircle(
      sunCenter,
      size.width * (0.18 + progress * 0.24),
      Paint()
        ..shader = RadialGradient(
          colors: [
            const Color(0xFFFFF3D3).withValues(alpha: 0.62 * progress),
            const Color(0xFFFFA05C).withValues(alpha: 0.22 * progress),
            Colors.transparent,
          ],
        ).createShader(Rect.fromCircle(
          center: sunCenter,
          radius: size.width * 0.42,
        )),
    );
  }

  @override
  bool shouldRepaint(covariant SearchTransitionPainter oldDelegate) {
    return oldDelegate.progress != progress;
  }
}

class ResultsPage extends StatefulWidget {
  const ResultsPage({
    required this.imageFile,
    required this.initialPrompt,
    this.remoteSessionId,
    this.remoteCandidates,
    this.pendingRemoteSession,
    this.pendingRemoteCandidates,
    super.key,
  });

  final File? imageFile;
  final String initialPrompt;
  final String? remoteSessionId;
  final List<DemoCandidate>? remoteCandidates;
  final Future<RemoteSessionDraft?>? pendingRemoteSession;
  final Future<List<DemoCandidate>?>? pendingRemoteCandidates;

  @override
  State<ResultsPage> createState() => _ResultsPageState();
}

class _ResultsPageState extends State<ResultsPage>
    with TickerProviderStateMixin {
  late final TextEditingController _promptController;
  late final AnimationController _streamController;
  late final AnimationController _skyController;
  late String _sessionId;
  late List<DemoCandidate> _candidates;
  int _visibleCount = 0;
  int _streamRunId = 0;
  bool _isStreaming = true;
  bool _isListening = false;
  bool _waitingForInitialRemote = false;
  String? _activePlatform;
  MvpFilterSpec _filterSpec = const MvpFilterSpec();
  CandidateSortMode _sortMode = CandidateSortMode.match;
  String? _selectedShoeSize;
  final List<DemoCandidate> _comparePool = [];

  List<DemoCandidate> get _filteredCandidates {
    final candidates =
        _candidates.where(_filterSpec.matches).toList(growable: false);
    final sorted = candidates.toList();
    switch (_sortMode) {
      case CandidateSortMode.match:
        sorted.sort((a, b) => b.matchScore.compareTo(a.matchScore));
      case CandidateSortMode.price:
        sorted.sort((a, b) => a.amount.compareTo(b.amount));
      case CandidateSortMode.priceHigh:
        sorted.sort((a, b) => b.amount.compareTo(a.amount));
      case CandidateSortMode.rating:
        sorted.sort((a, b) => b.rating.compareTo(a.rating));
      case CandidateSortMode.delivery:
        sorted.sort((a, b) => a.deliveryDays.compareTo(b.deliveryDays));
    }
    return sorted;
  }

  List<DemoCandidate> get _presentationCandidates {
    final grouped = <String, List<DemoCandidate>>{};
    for (final candidate in _filteredCandidates) {
      grouped.putIfAbsent(candidate.platform, () => []).add(candidate);
    }
    return [
      for (final group in grouped.values) ...group,
    ];
  }

  List<DemoSuggestion> get _suggestions {
    final suggestions = <DemoSuggestion>[];
    if (_filteredCandidates.isEmpty && _filterSpec.priceMax != null) {
      final nextPrice = (_filterSpec.priceMax! + 100).clamp(400, 900).round();
      suggestions.add(
        DemoSuggestion(
          title: '放宽到 $nextPrice 以内',
          reason: '当前条件太紧',
          prompt: '$nextPrice以内',
          icon: Icons.tune_rounded,
          color: const Color(0xFFFFD37B),
        ),
      );
    }
    if (!_filterSpec.stockOnly) {
      suggestions.add(
        const DemoSuggestion(
          title: '只看有货',
          reason: '减少无效候选',
          prompt: '只看有货',
          icon: Icons.inventory_2_rounded,
          color: Color(0xFF8BFFD9),
        ),
      );
    }
    if (_filterSpec.priceMax == null || _filterSpec.priceMax! > 500) {
      suggestions.add(
        const DemoSuggestion(
          title: '500 以内',
          reason: '预算收敛',
          prompt: '500以内',
          icon: Icons.currency_yen_rounded,
          color: Color(0xFF93B8FF),
        ),
      );
    }
    if (!_filterSpec.cheapestFirst) {
      suggestions.add(
        const DemoSuggestion(
          title: '先看最低价',
          reason: '按价格排序',
          prompt: '先看最低价',
          icon: Icons.south_rounded,
          color: Color(0xFFFFA4D3),
        ),
      );
    }
    if (_filterSpec.platform == null) {
      suggestions.add(
        const DemoSuggestion(
          title: '平台 A',
          reason: '锁定来源',
          prompt: '平台 A',
          icon: Icons.storefront_rounded,
          color: Color(0xFFFFE08A),
        ),
      );
    }
    return suggestions.take(3).toList(growable: false);
  }

  @override
  void initState() {
    super.initState();
    _sessionId = widget.remoteSessionId ??
        'LOCAL-${DateTime.now().millisecondsSinceEpoch.toRadixString(36).toUpperCase()}';
    _waitingForInitialRemote = widget.pendingRemoteSession != null ||
        widget.pendingRemoteCandidates != null;
    _candidates = widget.remoteCandidates?.isNotEmpty == true
        ? widget.remoteCandidates!
        : _waitingForInitialRemote
            ? const []
            : demoCandidates;
    _selectedShoeSize = UserPreferenceMemory.shoeSize;
    if (widget.initialPrompt.isNotEmpty) {
      _filterSpec = _filterSpec.mergePrompt(widget.initialPrompt);
      _sortMode = _sortModeFromPrompt(widget.initialPrompt) ??
          (_filterSpec.cheapestFirst ? CandidateSortMode.price : _sortMode);
    }
    _promptController = TextEditingController();
    _streamController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1600),
    )..repeat();
    _skyController = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 9),
    )..repeat();
    unawaited(_streamCards());
    if (widget.pendingRemoteSession != null) {
      unawaited(_applyRemoteSession(widget.pendingRemoteSession!));
    }
    if (widget.pendingRemoteCandidates != null) {
      unawaited(_applyRemoteCandidates(widget.pendingRemoteCandidates!));
    }
  }

  @override
  void dispose() {
    _promptController.dispose();
    _streamController.dispose();
    _skyController.dispose();
    super.dispose();
  }

  Future<void> _streamCards() async {
    final runId = ++_streamRunId;
    final streamCandidates = _presentationCandidates;
    final count = streamCandidates.length;
    if (count == 0 && _waitingForInitialRemote) {
      setState(() {
        _visibleCount = 0;
        _isStreaming = true;
        _activePlatform = '商品池';
      });
      return;
    }
    setState(() {
      _visibleCount = count == 0 ? 0 : 1;
      _isStreaming = true;
      _activePlatform = count == 0 ? null : streamCandidates.first.platform;
    });

    for (var index = _visibleCount; index < count; index += 1) {
      await Future<void>.delayed(const Duration(milliseconds: 220));
      if (!mounted || runId != _streamRunId) return;
      setState(() {
        _visibleCount = index + 1;
        _activePlatform = streamCandidates[index].platform;
      });
    }

    if (!mounted || runId != _streamRunId) return;
    setState(() {
      _isStreaming = false;
      _activePlatform = null;
    });
  }

  void _submitPrompt([String? quickPrompt]) {
    final prompt = quickPrompt ?? _promptController.text.trim();
    if (prompt.isEmpty) return;
    FocusScope.of(context).unfocus();
    final remoteCandidates = requirementSubmitter.submitSessionTurn(
      sessionId: _sessionId,
      text: prompt,
    );
    setState(() {
      _filterSpec = _filterSpec.mergePrompt(prompt);
      _sortMode = _sortModeFromPrompt(prompt) ??
          (_filterSpec.cheapestFirst ? CandidateSortMode.price : _sortMode);
      _promptController.clear();
    });
    unawaited(_streamCards());
    unawaited(_applyRemoteCandidates(remoteCandidates));
  }

  Future<void> _applyRemoteCandidates(
    Future<List<DemoCandidate>?> remoteCandidates,
  ) async {
    final candidates = await remoteCandidates;
    if (!mounted) return;
    if (candidates == null || candidates.isEmpty) {
      setState(() {
        _waitingForInitialRemote = false;
        if (_candidates.isEmpty) _candidates = demoCandidates;
      });
      unawaited(_streamCards());
      return;
    }
    setState(() {
      _waitingForInitialRemote = false;
      _candidates = candidates;
      _comparePool.removeWhere(
        (item) => !_candidates.any(
          (candidate) => candidate.candidateItemId == item.candidateItemId,
        ),
      );
    });
    unawaited(_streamCards());
  }

  Future<void> _applyRemoteSession(
    Future<RemoteSessionDraft?> remoteSession,
  ) async {
    final session = await remoteSession;
    if (!mounted) return;
    if (session == null || session.candidates.isEmpty) {
      setState(() {
        _waitingForInitialRemote = false;
        if (_candidates.isEmpty) _candidates = demoCandidates;
      });
      unawaited(_streamCards());
      return;
    }
    setState(() {
      _waitingForInitialRemote = false;
      _sessionId = session.sessionId;
      _candidates = session.candidates;
      _comparePool.removeWhere(
        (item) => !_candidates.any(
          (candidate) => candidate.candidateItemId == item.candidateItemId,
        ),
      );
    });
    unawaited(_streamCards());
  }

  void _changeSortMode(CandidateSortMode mode) {
    if (_sortMode == mode) return;
    setState(() => _sortMode = mode);
    unawaited(_streamCards());
  }

  void _applyFilterSpec(MvpFilterSpec spec) {
    setState(() {
      _filterSpec = spec;
      if (spec.cheapestFirst) _sortMode = CandidateSortMode.price;
    });
    unawaited(_streamCards());
  }

  Future<void> _openSortSheet() async {
    final selected = await showModalBottomSheet<CandidateSortMode>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (context) => SortModeSheet(current: _sortMode),
    );
    if (selected != null) _changeSortMode(selected);
  }

  Future<void> _openPlatformSheet() async {
    final selected = await showModalBottomSheet<String?>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (context) => PlatformFilterSheet(current: _filterSpec.platform),
    );
    if (!mounted) return;
    if (selected == '__clear__') {
      _applyFilterSpec(_filterSpec.withPlatform(null));
    } else if (selected != null) {
      _applyFilterSpec(_filterSpec.withPlatform(selected));
    }
  }

  Future<void> _openAdvancedFilterSheet() async {
    final selected = await showModalBottomSheet<MvpFilterSpec>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (context) => AdvancedFilterSheet(initial: _filterSpec),
    );
    if (selected != null) _applyFilterSpec(selected);
  }

  CandidateSortMode? _sortModeFromPrompt(String prompt) {
    if (prompt.contains('好评') ||
        prompt.contains('评分') ||
        prompt.contains('评价')) {
      return CandidateSortMode.rating;
    }
    if (prompt.contains('送达') ||
        prompt.contains('到货') ||
        prompt.contains('最快')) {
      return CandidateSortMode.delivery;
    }
    if (prompt.contains('最低') ||
        prompt.contains('低价') ||
        prompt.contains('便宜') ||
        prompt.contains('价格优先')) {
      return CandidateSortMode.price;
    }
    if (prompt.contains('最高价') ||
        prompt.contains('高价优先') ||
        prompt.contains('贵的优先')) {
      return CandidateSortMode.priceHigh;
    }
    return null;
  }

  Future<void> _saveShoeSize(String? shoeSize) async {
    if (shoeSize == null || shoeSize.isEmpty) return;
    setState(() => _selectedShoeSize = shoeSize);
    UserPreferenceMemory.shoeSize = shoeSize;
    await requirementSubmitter.saveShoeSizePreference(shoeSize);
    if (!mounted) return;
    _showResultMessage('已保存鞋码，下次会默认带入。');
  }

  Future<void> _startVoiceInput() async {
    if (_isListening) return;

    setState(() => _isListening = true);
    try {
      await voiceChannel.invokeMethod<bool>('ensurePermission');
      final spokenText = await voiceChannel.invokeMethod<String>('listen');
      if (!mounted) return;
      final text = spokenText?.trim();
      if (text == null || text.isEmpty) {
        _showResultMessage('没有听到内容，可以直接输入。');
        return;
      }
      _submitPrompt(text);
      _showResultMessage('已按语音要求继续收敛。');
    } on PlatformException catch (error) {
      if (!mounted) return;
      _showResultMessage(error.message ?? '暂时无法使用语音输入。');
    } on MissingPluginException {
      if (!mounted) return;
      _showResultMessage('当前平台暂不支持语音输入，可以先手动输入。');
    } finally {
      if (mounted) setState(() => _isListening = false);
    }
  }

  void _showResultMessage(String message) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          behavior: SnackBarBehavior.floating,
          duration: const Duration(seconds: 2),
        ),
      );
  }

  void _openCandidate(DemoCandidate candidate) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (context) => CandidateDetailSheet(
        candidate: candidate,
        sessionId: _sessionId,
        isCompared: _isCompared(candidate),
        onCompareToggle: () => _toggleCompare(candidate),
        onPay: () => _openPaymentSheet(candidate),
      ),
    );
  }

  void _openPaymentSheet(DemoCandidate candidate) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (context) => PaymentActionSheet(candidate: candidate),
    );
  }

  bool _isCompared(DemoCandidate candidate) {
    return _comparePool.any(
      (item) => item.candidateItemId == candidate.candidateItemId,
    );
  }

  void _toggleCompare(DemoCandidate candidate) {
    setState(() {
      final existingIndex = _comparePool.indexWhere(
        (item) => item.candidateItemId == candidate.candidateItemId,
      );
      if (existingIndex >= 0) {
        _comparePool.removeAt(existingIndex);
        return;
      }
      if (_comparePool.length >= 2) {
        _comparePool.removeAt(0);
      }
      _comparePool.add(candidate);
    });
  }

  @override
  Widget build(BuildContext context) {
    final visibleCandidates =
        _presentationCandidates.take(_visibleCount).toList();
    final suggestions = _suggestions;
    return Scaffold(
      resizeToAvoidBottomInset: true,
      body: Stack(
        children: [
          const Positioned.fill(child: WarmResultBackdrop()),
          SafeArea(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 24),
              children: [
                _ResultTopBar(
                  title: widget.imageFile == null ? '语音搜索结果' : '搜索结果',
                  onBack: () => Navigator.of(context).pop(),
                ),
                const SizedBox(height: 10),
                PromptDock(
                  controller: _promptController,
                  hintText: '继续收敛：500以内，只看有货',
                  onSubmit: () => _submitPrompt(),
                  onVoicePressed: _startVoiceInput,
                  isListening: _isListening,
                ),
                const SizedBox(height: 8),
                QuickPromptRow(onSelected: _submitPrompt),
                const SizedBox(height: 12),
                ShoeRequiredInfoPanel(
                  selectedSize: _selectedShoeSize,
                  onSizeChanged: _saveShoeSize,
                ),
                if (_comparePool.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  ComparisonPoolPanel(
                    candidates: _comparePool,
                    onRemove: _toggleCompare,
                  ),
                ],
                const SizedBox(height: 12),
                ProductListToolbar(
                  sortMode: _sortMode,
                  filterSpec: _filterSpec,
                  onSortPressed: _openSortSheet,
                  onPlatformPressed: _openPlatformSheet,
                  onFilterPressed: _openAdvancedFilterSheet,
                ),
                const SizedBox(height: 8),
                AnimatedBuilder(
                  animation: _streamController,
                  builder: (context, _) {
                    return PlatformStreamedCandidateList(
                      candidates: visibleCandidates,
                      activePlatform: _activePlatform,
                      isStreaming: _isStreaming,
                      shimmer: _streamController.value,
                      onOpen: _openCandidate,
                      onPay: _openPaymentSheet,
                    );
                  },
                ),
                if (!_isStreaming && visibleCandidates.isEmpty)
                  EmptyResultsCard(
                    onLoosen: () => _submitPrompt('放宽到600以内'),
                  ),
                if (suggestions.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  MvpSuggestionStrip(
                    suggestions: suggestions,
                    onSelected: (suggestion) =>
                        _submitPrompt(suggestion.prompt),
                  ),
                ],
              ],
            ),
          ),
          Positioned.fill(
            child: IgnorePointer(
              child: AnimatedBuilder(
                animation: _skyController,
                builder: (context, _) => CustomPaint(
                  painter: WarmSparkPainter(progress: _skyController.value),
                  size: Size.infinite,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class WarmResultBackdrop extends StatefulWidget {
  const WarmResultBackdrop({super.key});

  @override
  State<WarmResultBackdrop> createState() => _WarmResultBackdropState();
}

class _WarmResultBackdropState extends State<WarmResultBackdrop>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 14),
    )..repeat();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _controller,
      builder: (context, _) {
        return CustomPaint(
          painter: WarmResultPainter(progress: _controller.value),
          child: Container(
            decoration: const BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
                colors: [
                  Color(0xFF37283E),
                  Color(0xFF80615F),
                  Color(0xFFE4A24D),
                  Color(0xFFFFB139),
                ],
                stops: [0, 0.38, 0.72, 1],
              ),
            ),
          ),
        );
      },
    );
  }
}

class WarmResultPainter extends CustomPainter {
  WarmResultPainter({required this.progress});

  final double progress;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    _drawSoftGlow(
      canvas,
      rect,
      const Alignment(-0.82, -0.92),
      const Color(0xFFB7A2B6),
      0.58,
      0.30,
    );
    _drawSoftGlow(
      canvas,
      rect,
      const Alignment(0.82, -0.28),
      const Color(0xFFFFCF7A),
      0.78,
      0.38,
    );
    _drawSoftGlow(
      canvas,
      rect,
      const Alignment(-0.38, 0.72),
      const Color(0xFF3E2747),
      0.88,
      0.34,
    );

    final wave = sin(progress * 2 * pi);
    final bandPaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.2
      ..color = Colors.white.withValues(alpha: 0.18)
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 0.7);
    final path = Path()
      ..moveTo(size.width * 0.06, size.height * (0.14 + wave * 0.012))
      ..quadraticBezierTo(
        size.width * 0.48,
        size.height * (0.09 - wave * 0.018),
        size.width * 0.94,
        size.height * (0.15 + wave * 0.014),
      )
      ..quadraticBezierTo(
        size.width * 0.98,
        size.height * 0.48,
        size.width * 0.86,
        size.height * 0.92,
      );
    canvas.drawPath(path, bandPaint);

    final vignette = Paint()
      ..shader = LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [
          Colors.black.withValues(alpha: 0.06),
          Colors.black.withValues(alpha: 0.22),
        ],
      ).createShader(rect);
    canvas.drawRect(rect, vignette);
  }

  void _drawSoftGlow(
    Canvas canvas,
    Rect rect,
    Alignment center,
    Color color,
    double radius,
    double alpha,
  ) {
    final paint = Paint()
      ..shader = RadialGradient(
        center: center,
        radius: radius,
        colors: [color.withValues(alpha: alpha), color.withValues(alpha: 0)],
      ).createShader(rect);
    canvas.drawRect(rect, paint);
  }

  @override
  bool shouldRepaint(covariant WarmResultPainter oldDelegate) {
    return oldDelegate.progress != progress;
  }
}

class WarmSparkPainter extends CustomPainter {
  WarmSparkPainter({required this.progress});

  final double progress;

  @override
  void paint(Canvas canvas, Size size) {
    const colors = [
      Color(0xFFFFF2D1),
      Color(0xFFFFC76E),
      Color(0xFFE9D4FF),
    ];
    for (var i = 0; i < 5; i += 1) {
      final local = (progress * 0.82 + i * 0.19) % 1;
      final fade = sin(local * pi).clamp(0.0, 1.0).toDouble();
      final start = Offset(
        size.width * (1.08 - local * 1.26),
        size.height * (0.08 + i * 0.16 + local * 0.06),
      );
      final end = start + Offset(-64 - i * 8, 22 + i * 3);
      final color = colors[i % colors.length];
      final paint = Paint()
        ..shader = LinearGradient(
          colors: [
            Colors.white.withValues(alpha: 0),
            color.withValues(alpha: 0.46 * fade),
            Colors.white.withValues(alpha: 0),
          ],
        ).createShader(Rect.fromPoints(start, end))
        ..strokeWidth = 1.0 + (i % 2) * 0.35
        ..strokeCap = StrokeCap.round;
      canvas.drawLine(start, end, paint);
    }
  }

  @override
  bool shouldRepaint(covariant WarmSparkPainter oldDelegate) {
    return oldDelegate.progress != progress;
  }
}

class AnimatedAuroraBackdrop extends StatefulWidget {
  const AnimatedAuroraBackdrop({this.intense = false, super.key});

  final bool intense;

  @override
  State<AnimatedAuroraBackdrop> createState() => _AnimatedAuroraBackdropState();
}

class _AnimatedAuroraBackdropState extends State<AnimatedAuroraBackdrop>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 12),
    )..repeat();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _controller,
      builder: (context, _) {
        return DecoratedBox(
          decoration: const BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: [
                Color(0xFF000000),
                Color(0xFF030309),
                Color(0xFF08081A),
                Color(0xFF141033),
                Color(0xFF080513),
                Color(0xFF000000),
              ],
              stops: [0, 0.20, 0.42, 0.60, 0.78, 1],
            ),
          ),
          child: CustomPaint(
            painter: AuroraPainter(
              progress: _controller.value,
              intense: widget.intense,
            ),
            child: const SizedBox.expand(),
          ),
        );
      },
    );
  }
}

class AuroraPainter extends CustomPainter {
  AuroraPainter({required this.progress, required this.intense});

  final double progress;
  final bool intense;

  @override
  void paint(Canvas canvas, Size size) {
    _drawSampleStyleGlow(canvas, size);
    _drawDotGrid(canvas, size);

    final vignette = Paint()
      ..shader = RadialGradient(
        center: const Alignment(0, -0.12),
        radius: 1.05,
        colors: [
          Colors.transparent,
          Colors.black.withValues(alpha: 0.52),
        ],
      ).createShader(Offset.zero & size);
    canvas.drawRect(Offset.zero & size, vignette);
  }

  void _drawDotGrid(Canvas canvas, Size size) {
    final spacing = intense ? 12.5 : 14.0;
    final maxY = size.height * 0.98;
    final paint = Paint();
    for (var x = spacing * 0.5; x < size.width; x += spacing) {
      for (var y = spacing * 0.5; y < maxY; y += spacing) {
        final shimmer =
            0.78 + 0.22 * sin(progress * 2 * pi + x * 0.018 + y * 0.012);
        final horizonLift =
            exp(-pow((y - size.height * 0.54) / (size.height * 0.24), 2));
        final topLift = y < size.height * 0.38 ? 0.55 : 0.0;
        final alpha = (0.055 + horizonLift * 0.11 + topLift * 0.05) * shimmer;
        final coldTint = (sin(x * 0.025 + y * 0.018) + 1) / 2;
        paint.color = Color.lerp(
          Colors.white,
          const Color(0xFF5CFFF0),
          coldTint * 0.28,
        )!
            .withValues(alpha: alpha.clamp(0.045, 0.20).toDouble());
        canvas.drawCircle(Offset(x, y), intense ? 0.68 : 0.56, paint);
      }
    }
  }

  void _drawSampleStyleGlow(Canvas canvas, Size size) {
    final horizon = size.height * (0.51 + sin(progress * 2 * pi) * 0.008);
    final pulse = 0.82 + 0.18 * sin(progress * 2 * pi);

    final ambientRect = Rect.fromLTWH(0, horizon - 150, size.width, 430);
    final ambientPaint = Paint()
      ..shader = LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [
          Colors.transparent,
          const Color(0xFF4A63FF).withValues(alpha: 0.08),
          const Color(0xFF7D58FF).withValues(alpha: 0.26 * pulse),
          const Color(0xFF0ADFFF).withValues(alpha: 0.18),
          const Color(0xFF0B0B1C).withValues(alpha: 0.20),
          Colors.transparent,
        ],
        stops: const [0, 0.25, 0.48, 0.66, 0.80, 1],
      ).createShader(ambientRect);
    canvas.drawRect(ambientRect, ambientPaint);

    final leftWing = Path()
      ..moveTo(-size.width * 0.30, horizon - size.height * 0.18)
      ..cubicTo(
        size.width * 0.05,
        horizon - size.height * 0.06,
        size.width * 0.26,
        horizon + size.height * 0.03,
        size.width * 0.56,
        horizon + size.height * 0.07,
      )
      ..lineTo(size.width * 0.54, horizon + size.height * 0.21)
      ..cubicTo(
        size.width * 0.25,
        horizon + size.height * 0.18,
        size.width * 0.04,
        horizon + size.height * 0.10,
        -size.width * 0.28,
        horizon + size.height * 0.05,
      )
      ..close();
    final leftPaint = Paint()
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 30)
      ..shader = RadialGradient(
        center: const Alignment(-0.82, 0.15),
        radius: 0.92,
        colors: [
          const Color(0xFF25F3FF).withValues(alpha: 0.54 * pulse),
          const Color(0xFF6871FF).withValues(alpha: 0.36),
          const Color(0xFFA45BFF).withValues(alpha: 0.22),
          const Color(0x00000000),
        ],
      ).createShader(Offset.zero & size);
    canvas.drawPath(leftWing, leftPaint);

    final rightWing = Path()
      ..moveTo(size.width * 1.30, horizon - size.height * 0.18)
      ..cubicTo(
        size.width * 0.95,
        horizon - size.height * 0.06,
        size.width * 0.74,
        horizon + size.height * 0.03,
        size.width * 0.44,
        horizon + size.height * 0.07,
      )
      ..lineTo(size.width * 0.46, horizon + size.height * 0.21)
      ..cubicTo(
        size.width * 0.75,
        horizon + size.height * 0.18,
        size.width * 0.96,
        horizon + size.height * 0.10,
        size.width * 1.28,
        horizon + size.height * 0.05,
      )
      ..close();
    final rightPaint = Paint()
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 30)
      ..shader = RadialGradient(
        center: const Alignment(0.90, 0.16),
        radius: 0.92,
        colors: [
          const Color(0xFFA25DFF).withValues(alpha: 0.50 * pulse),
          const Color(0xFF4C68FF).withValues(alpha: 0.36),
          const Color(0xFF00D7FF).withValues(alpha: 0.20),
          const Color(0x00000000),
        ],
      ).createShader(Offset.zero & size);
    canvas.drawPath(rightWing, rightPaint);

    final underGlow = Paint()
      ..shader = RadialGradient(
        center: const Alignment(0.0, 0.52),
        radius: 0.82,
        colors: [
          const Color(0xFF343A81).withValues(alpha: 0.40),
          const Color(0xFF171030).withValues(alpha: 0.34),
          Colors.transparent,
        ],
      ).createShader(Offset.zero & size);
    canvas.drawRect(Offset.zero & size, underGlow);

    final hairlinePaint = Paint()
      ..shader = LinearGradient(
        colors: [
          Colors.transparent,
          const Color(0xFF7F8BFF).withValues(alpha: 0.42),
          const Color(0xFFB16DFF).withValues(alpha: 0.48),
          const Color(0xFF00E5FF).withValues(alpha: 0.32),
          Colors.transparent,
        ],
      ).createShader(Rect.fromLTWH(0, horizon, size.width, 1.6))
      ..strokeWidth = 1.1;
    canvas.drawLine(
      Offset(0, horizon),
      Offset(size.width, horizon),
      hairlinePaint,
    );
  }

  @override
  bool shouldRepaint(covariant AuroraPainter oldDelegate) {
    return oldDelegate.progress != progress || oldDelegate.intense != intense;
  }
}

class MeteorPainter extends CustomPainter {
  MeteorPainter({required this.progress});

  final double progress;

  @override
  void paint(Canvas canvas, Size size) {
    const colors = [
      Color(0xFFEFFFFB),
      Color(0xFF8EFFF0),
      Color(0xFFFFB9DB),
      Color(0xFFFFD685),
    ];
    for (var i = 0; i < 7; i += 1) {
      final local = (progress + i * 0.137) % 1;
      final fade = sin(local * pi).clamp(0.0, 1.0).toDouble();
      final color = colors[i % colors.length];
      final start = Offset(
        size.width * (1.08 - local * 1.42),
        size.height * (0.06 + i * 0.105 + local * 0.16),
      );
      final end = start + Offset(-112 - i * 8, 44 + i * 4);
      final paint = Paint()
        ..shader = LinearGradient(
          colors: [
            Colors.white.withValues(alpha: 0),
            color.withValues(alpha: 0.72 * fade),
            Colors.white.withValues(alpha: 0),
          ],
        ).createShader(Rect.fromPoints(start, end))
        ..strokeWidth = 1.0 + (i % 3) * 0.35
        ..strokeCap = StrokeCap.round;
      canvas.drawLine(start, end, paint);
      canvas.drawCircle(
        start,
        1.4 + (i % 2) * 0.45,
        Paint()..color = color.withValues(alpha: 0.70 * fade),
      );
    }
  }

  @override
  bool shouldRepaint(covariant MeteorPainter oldDelegate) {
    return oldDelegate.progress != progress;
  }
}

class HomeTopBar extends StatelessWidget {
  const HomeTopBar({
    required this.onMenuPressed,
    required this.cityLabel,
    required this.isLocating,
    required this.onLocationPressed,
    super.key,
  });

  final VoidCallback onMenuPressed;
  final String cityLabel;
  final bool isLocating;
  final VoidCallback onLocationPressed;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Tooltip(
          message: '历史对话',
          child: GlassIconButton(
            icon: Icons.menu_rounded,
            onPressed: onMenuPressed,
          ),
        ),
        const SizedBox(width: 12),
        const Spacer(),
        Tooltip(
          message: '获取当前位置',
          child: Material(
            color: Colors.white.withValues(alpha: 0.92),
            borderRadius: BorderRadius.circular(999),
            child: InkWell(
              borderRadius: BorderRadius.circular(999),
              onTap: onLocationPressed,
              child: Padding(
                padding:
                    const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (isLocating)
                      const SizedBox(
                        width: 15,
                        height: 15,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: Color(0xFF090A10),
                        ),
                      )
                    else
                      const Icon(
                        Icons.location_on_rounded,
                        color: Color(0xFF090A10),
                        size: 17,
                      ),
                    const SizedBox(width: 5),
                    Text(
                      cityLabel,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: Color(0xFF090A10),
                        fontSize: 12.5,
                        fontWeight: FontWeight.w900,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class HomeHeroPrompt extends StatelessWidget {
  const HomeHeroPrompt({super.key});

  @override
  Widget build(BuildContext context) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        const BrandMark(size: 82, radius: 26),
        const SizedBox(height: 18),
        Text(
          '拍照、语音或文字，生成可比较的商品候选。',
          textAlign: TextAlign.center,
          style: TextStyle(
            color: Colors.white.withValues(alpha: 0.72),
            fontSize: 15,
            fontWeight: FontWeight.w700,
            height: 1.45,
          ),
        ),
      ],
    );
  }
}

enum _SelectionHandle {
  topLeft,
  topRight,
  bottomLeft,
  bottomRight,
  top,
  right,
  bottom,
  left,
}

class ProductSubjectSelectionPage extends StatefulWidget {
  const ProductSubjectSelectionPage({required this.imageFile, super.key});

  final File imageFile;

  @override
  State<ProductSubjectSelectionPage> createState() =>
      _ProductSubjectSelectionPageState();
}

class _ProductSubjectSelectionPageState
    extends State<ProductSubjectSelectionPage> {
  static const _minSelectionSize = 0.16;

  Size? _imageSize;
  Rect _selection = const Rect.fromLTWH(0.18, 0.10, 0.64, 0.78);

  @override
  void initState() {
    super.initState();
    unawaited(_loadImageSize());
  }

  Future<void> _loadImageSize() async {
    final bytes = await widget.imageFile.readAsBytes();
    final codec = await instantiateImageCodec(bytes);
    final frame = await codec.getNextFrame();
    final image = frame.image;
    if (!mounted) {
      image.dispose();
      codec.dispose();
      return;
    }

    setState(() {
      _imageSize = Size(image.width.toDouble(), image.height.toDouble());
      _selection = _defaultSubjectRect(_imageSize!);
    });
    image.dispose();
    codec.dispose();
  }

  Rect _defaultSubjectRect(Size imageSize) {
    if (imageSize.height >= imageSize.width) {
      return const Rect.fromLTWH(0.18, 0.10, 0.64, 0.78);
    }
    return const Rect.fromLTWH(0.14, 0.16, 0.72, 0.68);
  }

  Rect _imageRectFor(Size boxSize) {
    final imageSize = _imageSize ?? const Size(3, 4);
    final fitted = applyBoxFit(BoxFit.contain, imageSize, boxSize);
    return Alignment.center.inscribe(fitted.destination, Offset.zero & boxSize);
  }

  Rect _selectionRectFor(Rect imageRect) {
    return Rect.fromLTWH(
      imageRect.left + _selection.left * imageRect.width,
      imageRect.top + _selection.top * imageRect.height,
      _selection.width * imageRect.width,
      _selection.height * imageRect.height,
    );
  }

  void _moveSelection(DragUpdateDetails details, Rect imageRect) {
    if (imageRect.width <= 0 || imageRect.height <= 0) return;
    final nextLeft = (_selection.left + details.delta.dx / imageRect.width)
        .clamp(0.0, 1.0 - _selection.width)
        .toDouble();
    final nextTop = (_selection.top + details.delta.dy / imageRect.height)
        .clamp(0.0, 1.0 - _selection.height)
        .toDouble();
    setState(() {
      _selection = Rect.fromLTWH(
        nextLeft,
        nextTop,
        _selection.width,
        _selection.height,
      );
    });
  }

  void _resizeSelection(
    DragUpdateDetails details,
    Rect imageRect,
    _SelectionHandle handle,
  ) {
    if (imageRect.width <= 0 || imageRect.height <= 0) return;
    final dx = details.delta.dx / imageRect.width;
    final dy = details.delta.dy / imageRect.height;
    var left = _selection.left;
    var top = _selection.top;
    var right = _selection.right;
    var bottom = _selection.bottom;

    switch (handle) {
      case _SelectionHandle.topLeft:
        left += dx;
        top += dy;
      case _SelectionHandle.topRight:
        right += dx;
        top += dy;
      case _SelectionHandle.bottomLeft:
        left += dx;
        bottom += dy;
      case _SelectionHandle.bottomRight:
        right += dx;
        bottom += dy;
      case _SelectionHandle.top:
        top += dy;
      case _SelectionHandle.right:
        right += dx;
      case _SelectionHandle.bottom:
        bottom += dy;
      case _SelectionHandle.left:
        left += dx;
    }

    left = left.clamp(0.0, 1.0).toDouble();
    top = top.clamp(0.0, 1.0).toDouble();
    right = right.clamp(0.0, 1.0).toDouble();
    bottom = bottom.clamp(0.0, 1.0).toDouble();

    if (right - left < _minSelectionSize) {
      if (_isLeftHandle(handle)) {
        left = (right - _minSelectionSize).clamp(0.0, 1.0).toDouble();
      } else {
        right = (left + _minSelectionSize).clamp(0.0, 1.0).toDouble();
      }
    }
    if (bottom - top < _minSelectionSize) {
      if (_isTopHandle(handle)) {
        top = (bottom - _minSelectionSize).clamp(0.0, 1.0).toDouble();
      } else {
        bottom = (top + _minSelectionSize).clamp(0.0, 1.0).toDouble();
      }
    }

    setState(() => _selection = Rect.fromLTRB(left, top, right, bottom));
  }

  bool _isLeftHandle(_SelectionHandle handle) {
    return handle == _SelectionHandle.topLeft ||
        handle == _SelectionHandle.bottomLeft ||
        handle == _SelectionHandle.left;
  }

  bool _isTopHandle(_SelectionHandle handle) {
    return handle == _SelectionHandle.topLeft ||
        handle == _SelectionHandle.topRight ||
        handle == _SelectionHandle.top;
  }

  void _confirmSelection() {
    Navigator.of(context).pop(
      RecognitionImageSelection(
        left: _selection.left,
        top: _selection.top,
        width: _selection.width,
        height: _selection.height,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFF050507),
      body: SafeArea(
        child: Stack(
          children: [
            Positioned.fill(
              child: LayoutBuilder(
                builder: (context, constraints) {
                  final boxSize = constraints.biggest;
                  final imageRect = _imageRectFor(boxSize);
                  final selectionRect = _selectionRectFor(imageRect);
                  return Stack(
                    children: [
                      Positioned.fromRect(
                        rect: imageRect,
                        child:
                            Image.file(widget.imageFile, fit: BoxFit.contain),
                      ),
                      Positioned.fill(
                        child: CustomPaint(
                          painter: SubjectSelectionPainter(
                            selectionRect: selectionRect,
                          ),
                        ),
                      ),
                      Positioned.fromRect(
                        rect: selectionRect,
                        child: GestureDetector(
                          behavior: HitTestBehavior.translucent,
                          onPanUpdate: (details) =>
                              _moveSelection(details, imageRect),
                        ),
                      ),
                      ..._buildHandles(imageRect, selectionRect),
                    ],
                  );
                },
              ),
            ),
            Positioned(
              left: 14,
              right: 14,
              top: 12,
              child: Row(
                children: [
                  IconButton.filledTonal(
                    onPressed: () => Navigator.of(context).pop(),
                    icon: const Icon(Icons.close_rounded),
                    tooltip: '取消',
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      '调整识别主体',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: Colors.white.withValues(alpha: 0.94),
                        fontSize: 18,
                        fontWeight: FontWeight.w900,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Positioned(
              left: 16,
              right: 16,
              bottom: 16,
              child: ClipRRect(
                borderRadius: BorderRadius.circular(26),
                child: BackdropFilter(
                  filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
                  child: Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: const Color(0xFF090A10).withValues(alpha: 0.72),
                      borderRadius: BorderRadius.circular(26),
                      border: Border.all(
                        color: Colors.white.withValues(alpha: 0.16),
                      ),
                    ),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            const Icon(
                              Icons.auto_awesome_rounded,
                              color: Color(0xFFFFE7A8),
                              size: 18,
                            ),
                            const SizedBox(width: 7),
                            Expanded(
                              child: Text(
                                '已先圈定画面中央较明显主体，可拖动整体或拖拽白色边界微调。',
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: Colors.white.withValues(alpha: 0.78),
                                  fontSize: 12.5,
                                  height: 1.35,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 12),
                        Row(
                          children: [
                            Expanded(
                              child: OutlinedButton.icon(
                                onPressed: () => Navigator.of(context).pop(),
                                icon: const Icon(Icons.refresh_rounded),
                                label: const Text('重选图片'),
                                style: OutlinedButton.styleFrom(
                                  foregroundColor: Colors.white,
                                  side: BorderSide(
                                    color: Colors.white.withValues(alpha: 0.26),
                                  ),
                                ),
                              ),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: FilledButton.icon(
                                onPressed: _confirmSelection,
                                icon: const Icon(Icons.search_rounded),
                                label: const Text('确认搜索'),
                                style: FilledButton.styleFrom(
                                  backgroundColor: Colors.white,
                                  foregroundColor: const Color(0xFF090A10),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  List<Widget> _buildHandles(Rect imageRect, Rect selectionRect) {
    const size = 34.0;
    return [
      _buildHandle(
        imageRect,
        Offset(selectionRect.left, selectionRect.top),
        _SelectionHandle.topLeft,
        size,
      ),
      _buildHandle(
        imageRect,
        Offset(selectionRect.right, selectionRect.top),
        _SelectionHandle.topRight,
        size,
      ),
      _buildHandle(
        imageRect,
        Offset(selectionRect.left, selectionRect.bottom),
        _SelectionHandle.bottomLeft,
        size,
      ),
      _buildHandle(
        imageRect,
        Offset(selectionRect.right, selectionRect.bottom),
        _SelectionHandle.bottomRight,
        size,
      ),
      _buildHandle(
        imageRect,
        Offset(selectionRect.center.dx, selectionRect.top),
        _SelectionHandle.top,
        size,
      ),
      _buildHandle(
        imageRect,
        Offset(selectionRect.right, selectionRect.center.dy),
        _SelectionHandle.right,
        size,
      ),
      _buildHandle(
        imageRect,
        Offset(selectionRect.center.dx, selectionRect.bottom),
        _SelectionHandle.bottom,
        size,
      ),
      _buildHandle(
        imageRect,
        Offset(selectionRect.left, selectionRect.center.dy),
        _SelectionHandle.left,
        size,
      ),
    ];
  }

  Widget _buildHandle(
    Rect imageRect,
    Offset center,
    _SelectionHandle handle,
    double size,
  ) {
    return Positioned(
      left: center.dx - size / 2,
      top: center.dy - size / 2,
      width: size,
      height: size,
      child: GestureDetector(
        behavior: HitTestBehavior.translucent,
        onPanUpdate: (details) => _resizeSelection(details, imageRect, handle),
        child: Center(
          child: Container(
            width: 15,
            height: 15,
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(5),
              boxShadow: [
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.35),
                  blurRadius: 10,
                  offset: const Offset(0, 2),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class SubjectSelectionPainter extends CustomPainter {
  const SubjectSelectionPainter({required this.selectionRect});

  final Rect selectionRect;

  @override
  void paint(Canvas canvas, Size size) {
    final full = Offset.zero & size;
    final dimPaint = Paint()..color = Colors.black.withValues(alpha: 0.52);
    canvas
      ..drawRect(Rect.fromLTRB(0, 0, size.width, selectionRect.top), dimPaint)
      ..drawRect(
        Rect.fromLTRB(0, selectionRect.bottom, size.width, size.height),
        dimPaint,
      )
      ..drawRect(
        Rect.fromLTRB(
            0, selectionRect.top, selectionRect.left, selectionRect.bottom),
        dimPaint,
      )
      ..drawRect(
        Rect.fromLTRB(
          selectionRect.right,
          selectionRect.top,
          size.width,
          selectionRect.bottom,
        ),
        dimPaint,
      );

    canvas.drawRect(
      selectionRect,
      Paint()..color = Colors.white.withValues(alpha: 0.10),
    );

    final borderPaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.2
      ..color = Colors.white.withValues(alpha: 0.50);
    canvas.drawRRect(
      RRect.fromRectAndRadius(selectionRect, const Radius.circular(18)),
      borderPaint,
    );

    final cornerPaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 5
      ..strokeCap = StrokeCap.round
      ..color = Colors.white;
    const corner = 44.0;
    const inset = 3.0;
    final left = selectionRect.left + inset;
    final top = selectionRect.top + inset;
    final right = selectionRect.right - inset;
    final bottom = selectionRect.bottom - inset;

    canvas
      ..drawLine(
          Offset(left, top + corner), Offset(left, top + 14), cornerPaint)
      ..drawLine(
          Offset(left + 14, top), Offset(left + corner, top), cornerPaint)
      ..drawLine(
          Offset(right - corner, top), Offset(right - 14, top), cornerPaint)
      ..drawLine(
          Offset(right, top + 14), Offset(right, top + corner), cornerPaint)
      ..drawLine(
          Offset(left, bottom - corner), Offset(left, bottom - 14), cornerPaint)
      ..drawLine(
          Offset(left + 14, bottom), Offset(left + corner, bottom), cornerPaint)
      ..drawLine(Offset(right - corner, bottom), Offset(right - 14, bottom),
          cornerPaint)
      ..drawLine(Offset(right, bottom - corner), Offset(right, bottom - 14),
          cornerPaint);

    final centerPaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1
      ..color = Colors.white.withValues(alpha: 0.28);
    canvas
      ..drawLine(
        Offset(selectionRect.center.dx, selectionRect.top + 12),
        Offset(selectionRect.center.dx, selectionRect.bottom - 12),
        centerPaint,
      )
      ..drawLine(
        Offset(selectionRect.left + 12, selectionRect.center.dy),
        Offset(selectionRect.right - 12, selectionRect.center.dy),
        centerPaint,
      );

    canvas.drawRect(full, Paint()..color = Colors.transparent);
  }

  @override
  bool shouldRepaint(covariant SubjectSelectionPainter oldDelegate) {
    return oldDelegate.selectionRect != selectionRect;
  }
}

class ImageSourceChooserSheet extends StatelessWidget {
  const ImageSourceChooserSheet({super.key});

  @override
  Widget build(BuildContext context) {
    final bottomPadding = MediaQuery.of(context).padding.bottom;
    return ClipRRect(
      borderRadius: const BorderRadius.vertical(top: Radius.circular(30)),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 20, sigmaY: 20),
        child: Container(
          padding: EdgeInsets.fromLTRB(18, 14, 18, 18 + bottomPadding),
          decoration: BoxDecoration(
            color: const Color(0xFF071735).withValues(alpha: 0.94),
            border: Border(
              top: BorderSide(color: Colors.white.withValues(alpha: 0.16)),
            ),
          ),
          child: SafeArea(
            top: false,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Center(
                  child: Container(
                    width: 42,
                    height: 4,
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(alpha: 0.30),
                      borderRadius: BorderRadius.circular(999),
                    ),
                  ),
                ),
                const SizedBox(height: 18),
                const Text(
                  '选择图片来源',
                  style: TextStyle(
                    color: Color(0xFFF4FFFC),
                    fontSize: 20,
                    fontWeight: FontWeight.w900,
                  ),
                ),
                const SizedBox(height: 6),
                Text(
                  '拍一张参考图，或者从相册上传本地图片。',
                  style: TextStyle(
                    color: Colors.white.withValues(alpha: 0.70),
                    fontSize: 13,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 18),
                ImageSourceOption(
                  icon: Icons.photo_camera_rounded,
                  title: '拍摄照片',
                  subtitle: '打开手机相机即时识别',
                  color: const Color(0xFF8DFFF1),
                  onTap: () => Navigator.of(context).pop(ImageSource.camera),
                ),
                const SizedBox(height: 10),
                ImageSourceOption(
                  icon: Icons.photo_library_rounded,
                  title: '上传本地图片',
                  subtitle: '从相册选择已有参考图',
                  color: const Color(0xFFFFC1E1),
                  onTap: () => Navigator.of(context).pop(ImageSource.gallery),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class ImageSourceOption extends StatelessWidget {
  const ImageSourceOption({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.color,
    required this.onTap,
    super.key,
  });

  final IconData icon;
  final String title;
  final String subtitle;
  final Color color;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: Colors.white.withValues(alpha: 0.10),
      borderRadius: BorderRadius.circular(22),
      child: InkWell(
        borderRadius: BorderRadius.circular(22),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
          child: Row(
            children: [
              Container(
                width: 46,
                height: 46,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: color.withValues(alpha: 0.18),
                  border: Border.all(color: color.withValues(alpha: 0.42)),
                ),
                child: Icon(icon, color: color, size: 24),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      style: const TextStyle(
                        color: Color(0xFFF4FFFC),
                        fontSize: 16,
                        fontWeight: FontWeight.w900,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      subtitle,
                      style: TextStyle(
                        color: Colors.white.withValues(alpha: 0.68),
                        fontSize: 12.5,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
              ),
              Icon(
                Icons.arrow_forward_ios_rounded,
                color: Colors.white.withValues(alpha: 0.48),
                size: 16,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class HomeSearchDock extends StatefulWidget {
  const HomeSearchDock({
    required this.controller,
    required this.focusNode,
    required this.isListening,
    required this.isPicking,
    required this.onSubmit,
    required this.onCameraPressed,
    required this.onVoicePressed,
    super.key,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final bool isListening;
  final bool isPicking;
  final VoidCallback onSubmit;
  final VoidCallback onCameraPressed;
  final VoidCallback onVoicePressed;

  @override
  State<HomeSearchDock> createState() => _HomeSearchDockState();
}

class _HomeSearchDockState extends State<HomeSearchDock>
    with SingleTickerProviderStateMixin {
  late final AnimationController _flow;

  @override
  void initState() {
    super.initState();
    _flow = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 5),
    )..repeat();
    widget.focusNode.addListener(_handleFocusChange);
  }

  @override
  void didUpdateWidget(covariant HomeSearchDock oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.focusNode != widget.focusNode) {
      oldWidget.focusNode.removeListener(_handleFocusChange);
      widget.focusNode.addListener(_handleFocusChange);
    }
  }

  @override
  void dispose() {
    widget.focusNode.removeListener(_handleFocusChange);
    _flow.dispose();
    super.dispose();
  }

  void _handleFocusChange() {
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _flow,
      builder: (context, child) {
        return CustomPaint(
          painter: SearchDockBorderPainter(
            progress: _flow.value,
            active: widget.focusNode.hasFocus,
          ),
          child: child,
        );
      },
      child: ClipRRect(
        borderRadius: BorderRadius.circular(30),
        child: BackdropFilter(
          filter: ImageFilter.blur(sigmaX: 22, sigmaY: 22),
          child: Container(
            constraints: const BoxConstraints(minHeight: 188),
            padding: const EdgeInsets.fromLTRB(20, 18, 16, 16),
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
                colors: [
                  const Color(0xFF303B72).withValues(alpha: 0.72),
                  const Color(0xFF111423).withValues(alpha: 0.88),
                  const Color(0xFF2D275E).withValues(alpha: 0.76),
                ],
              ),
              borderRadius: BorderRadius.circular(30),
              border: Border.all(
                color: Colors.white.withValues(alpha: 0.14),
              ),
              boxShadow: [
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.48),
                  blurRadius: 42,
                  offset: const Offset(0, 22),
                ),
                BoxShadow(
                  color: const Color(0xFF675DFF).withValues(alpha: 0.34),
                  blurRadius: 64,
                ),
              ],
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  height: 92,
                  child: TextField(
                    controller: widget.controller,
                    focusNode: widget.focusNode,
                    minLines: 2,
                    maxLines: 3,
                    textInputAction: TextInputAction.send,
                    onSubmitted: (_) => widget.onSubmit(),
                    style: const TextStyle(
                      color: Color(0xFFF7F8FF),
                      fontSize: 17,
                      height: 1.34,
                      fontWeight: FontWeight.w700,
                    ),
                    decoration: InputDecoration(
                      hintText: '',
                      hintStyle: TextStyle(
                        color: Colors.white.withValues(alpha: 0.42),
                        fontWeight: FontWeight.w700,
                      ),
                      border: InputBorder.none,
                      isDense: true,
                    ),
                  ),
                ),
                Container(
                  height: 1,
                  margin: const EdgeInsets.only(bottom: 16),
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      colors: [
                        Colors.white.withValues(alpha: 0),
                        Colors.white.withValues(alpha: 0.12),
                        const Color(0xFF6B56FF).withValues(alpha: 0.28),
                        Colors.white.withValues(alpha: 0),
                      ],
                    ),
                  ),
                ),
                Row(
                  children: [
                    HomeSearchActionButton(
                      tooltip: '拍照或上传图片',
                      icon: Icons.photo_camera_rounded,
                      isLoading: widget.isPicking,
                      onPressed:
                          widget.isPicking ? null : widget.onCameraPressed,
                    ),
                    const Spacer(),
                    HomeSearchActionButton(
                      tooltip: '语音搜索',
                      icon: widget.isListening
                          ? Icons.graphic_eq_rounded
                          : Icons.mic_rounded,
                      isActive: widget.isListening,
                      onPressed:
                          widget.isListening ? null : widget.onVoicePressed,
                    ),
                    HomeSearchActionButton(
                      tooltip: '提交搜索',
                      icon: Icons.arrow_upward_rounded,
                      isPrimary: true,
                      onPressed: widget.onSubmit,
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class HomeSearchActionButton extends StatelessWidget {
  const HomeSearchActionButton({
    required this.tooltip,
    required this.icon,
    required this.onPressed,
    this.isPrimary = false,
    this.isActive = false,
    this.isLoading = false,
    super.key,
  });

  final String tooltip;
  final IconData icon;
  final VoidCallback? onPressed;
  final bool isPrimary;
  final bool isActive;
  final bool isLoading;

  @override
  Widget build(BuildContext context) {
    final foreground =
        isPrimary ? const Color(0xFFF7FAFF) : const Color(0xFFEAF2FF);
    return Padding(
      padding: const EdgeInsets.only(left: 4),
      child: Tooltip(
        message: tooltip,
        child: Material(
          color: Colors.transparent,
          shape: const CircleBorder(),
          child: InkWell(
            customBorder: const CircleBorder(),
            onTap: onPressed,
            child: Ink(
              width: 40,
              height: 40,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                gradient: isPrimary || isActive
                    ? const LinearGradient(
                        colors: [
                          Color(0xFF006BFF),
                          Color(0xFF5147FF),
                          Color(0xFF8A5BFF),
                        ],
                      )
                    : null,
                color: isPrimary || isActive
                    ? null
                    : Colors.white.withValues(alpha: 0.10),
                border: Border.all(
                  color: Colors.white.withValues(alpha: 0.16),
                ),
              ),
              child: Center(
                child: isLoading
                    ? SizedBox(
                        width: 17,
                        height: 17,
                        child: CircularProgressIndicator(
                          strokeWidth: 2.2,
                          color: foreground,
                        ),
                      )
                    : Icon(icon, size: 20, color: foreground),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class HomeSearchModeChip extends StatelessWidget {
  const HomeSearchModeChip({
    required this.icon,
    required this.label,
    super.key,
  });

  final IconData icon;
  final String label;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: Colors.white.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: Colors.white.withValues(alpha: 0.10)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 15, color: Colors.white.withValues(alpha: 0.64)),
          const SizedBox(width: 5),
          Text(
            label,
            style: TextStyle(
              color: Colors.white.withValues(alpha: 0.72),
              fontSize: 12,
              fontWeight: FontWeight.w800,
            ),
          ),
        ],
      ),
    );
  }
}

class SearchDockBorderPainter extends CustomPainter {
  SearchDockBorderPainter({
    required this.progress,
    required this.active,
  });

  final double progress;
  final bool active;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final rrect = RRect.fromRectAndRadius(
      rect.deflate(2),
      const Radius.circular(30),
    );
    final colors = [
      const Color(0xFF24E8FF).withValues(alpha: active ? 0.72 : 0.42),
      const Color(0xFF5961FF).withValues(alpha: active ? 0.86 : 0.56),
      const Color(0xFF9B6DFF).withValues(alpha: active ? 0.74 : 0.46),
      const Color(0xFF24E8FF).withValues(alpha: active ? 0.72 : 0.42),
    ];

    final glow = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = active ? 9 : 7
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 16)
      ..shader = SweepGradient(
        colors: colors,
        transform: GradientRotation(progress * 2 * pi),
      ).createShader(rect);
    canvas.drawRRect(rrect, glow);

    final stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = active ? 1.6 : 1.1
      ..shader = SweepGradient(
        colors: colors,
        transform: GradientRotation((progress + 0.18) * 2 * pi),
      ).createShader(rect);
    canvas.drawRRect(rrect, stroke);
  }

  @override
  bool shouldRepaint(covariant SearchDockBorderPainter oldDelegate) {
    return oldDelegate.progress != progress || oldDelegate.active != active;
  }
}

class HomeHistoryDrawer extends StatelessWidget {
  const HomeHistoryDrawer({
    required this.onNewChat,
    super.key,
  });

  final VoidCallback onNewChat;

  static const _historyItems = [
    '白色跑鞋 500 以内',
    '通勤小白鞋对比',
    '赛里木湖拍照穿搭',
    '黑色板鞋有货优先',
    '轻便徒步鞋推荐',
    '同款运动鞋找低价',
  ];

  @override
  Widget build(BuildContext context) {
    final drawerWidth = min(MediaQuery.sizeOf(context).width * 0.84, 336.0);
    return Drawer(
      width: drawerWidth,
      elevation: 0,
      backgroundColor: Colors.transparent,
      child: ClipRRect(
        borderRadius: const BorderRadius.horizontal(right: Radius.circular(28)),
        child: BackdropFilter(
          filter: ImageFilter.blur(sigmaX: 20, sigmaY: 20),
          child: Container(
            color: Colors.white.withValues(alpha: 0.94),
            child: SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(18, 16, 18, 18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        const BrandMark(size: 40, radius: 13),
                        const SizedBox(width: 10),
                        const Expanded(
                          child: Text(
                            '比价助手',
                            style: TextStyle(
                              color: Color(0xFF111827),
                              fontSize: 22,
                              fontWeight: FontWeight.w900,
                            ),
                          ),
                        ),
                        IconButton(
                          tooltip: '收起',
                          onPressed: () => Navigator.of(context).pop(),
                          icon: const Icon(
                            Icons.keyboard_double_arrow_left_rounded,
                            color: Color(0xFF2D3748),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 18),
                    HomeDrawerPill(
                      icon: Icons.edit_rounded,
                      title: '新对话',
                      onTap: () {
                        Navigator.of(context).pop();
                        onNewChat();
                      },
                    ),
                    const SizedBox(height: 12),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 14,
                        vertical: 12,
                      ),
                      decoration: BoxDecoration(
                        color: const Color(0xFFF3F5F8),
                        borderRadius: BorderRadius.circular(22),
                      ),
                      child: const Row(
                        children: [
                          Icon(
                            Icons.search_rounded,
                            color: Color(0xFF4B5563),
                          ),
                          SizedBox(width: 10),
                          Expanded(
                            child: Text(
                              '搜索历史对话',
                              style: TextStyle(
                                color: Color(0xFF4B5563),
                                fontSize: 16,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 26),
                    Row(
                      children: [
                        const Text(
                          '最近',
                          style: TextStyle(
                            color: Color(0xFF6B7280),
                            fontSize: 18,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                        const SizedBox(width: 4),
                        Icon(
                          Icons.keyboard_arrow_down_rounded,
                          color: Colors.black.withValues(alpha: 0.46),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Expanded(
                      child: ListView.builder(
                        padding: EdgeInsets.zero,
                        itemCount: _historyItems.length,
                        itemBuilder: (context, index) {
                          return HistoryConversationTile(
                            title: _historyItems[index],
                          );
                        },
                      ),
                    ),
                    const SizedBox(height: 12),
                    Row(
                      children: [
                        CircleAvatar(
                          radius: 24,
                          backgroundColor: const Color(0xFF7890A0),
                          child: Text(
                            'L',
                            style: TextStyle(
                              color: Colors.white.withValues(alpha: 0.96),
                              fontWeight: FontWeight.w900,
                              fontSize: 20,
                            ),
                          ),
                        ),
                        const SizedBox(width: 12),
                        const Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                'Luyang',
                                style: TextStyle(
                                  color: Color(0xFF111827),
                                  fontSize: 18,
                                  fontWeight: FontWeight.w900,
                                ),
                              ),
                              SizedBox(height: 2),
                              Text(
                                '本地演示账号',
                                style: TextStyle(
                                  color: Color(0xFF6B7280),
                                  fontSize: 12.5,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ],
                          ),
                        ),
                        IconButton(
                          tooltip: '设置',
                          onPressed: () {},
                          icon: const Icon(
                            Icons.settings_rounded,
                            color: Color(0xFF111827),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class HomeDrawerPill extends StatelessWidget {
  const HomeDrawerPill({
    required this.icon,
    required this.title,
    required this.onTap,
    super.key,
  });

  final IconData icon;
  final String title;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: const Color(0xFFF0F0F2),
      borderRadius: BorderRadius.circular(24),
      child: InkWell(
        borderRadius: BorderRadius.circular(24),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 15),
          child: Row(
            children: [
              Icon(icon, color: const Color(0xFF111827), size: 25),
              const SizedBox(width: 14),
              Text(
                title,
                style: const TextStyle(
                  color: Color(0xFF111827),
                  fontSize: 20,
                  fontWeight: FontWeight.w900,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class HistoryConversationTile extends StatelessWidget {
  const HistoryConversationTile({
    required this.title,
    super.key,
  });

  final String title;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(16),
      onTap: () => Navigator.of(context).pop(),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 12),
        child: Row(
          children: [
            Expanded(
              child: Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  color: Color(0xFF111827),
                  fontSize: 16.5,
                  height: 1.2,
                  fontWeight: FontWeight.w800,
                ),
              ),
            ),
            Icon(
              Icons.more_vert_rounded,
              color: Colors.black.withValues(alpha: 0.54),
            ),
          ],
        ),
      ),
    );
  }
}

class RobotLogo extends StatelessWidget {
  const RobotLogo({this.size = 54, super.key});

  final double size;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: RobotLogoPainter()),
    );
  }
}

class RobotLogoPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final shortSide = min(size.width, size.height);

    final glowPaint = Paint()
      ..shader = RadialGradient(
        colors: [
          const Color(0xFF22F4FF).withValues(alpha: 0.40),
          const Color(0xFF7F6DFF).withValues(alpha: 0.16),
          const Color(0xFF020309).withValues(alpha: 0),
        ],
      ).createShader(rect.inflate(shortSide * 0.20));
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        rect.deflate(shortSide * 0.02),
        Radius.circular(shortSide * 0.34),
      ),
      glowPaint,
    );

    final badge = RRect.fromRectAndRadius(
      rect.deflate(shortSide * 0.08),
      Radius.circular(shortSide * 0.28),
    );
    final badgePaint = Paint()
      ..shader = const LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [
          Color(0xFF11182D),
          Color(0xFF090C17),
          Color(0xFF1E1638),
        ],
      ).createShader(rect);
    canvas.drawRRect(badge, badgePaint);

    final rimPaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = shortSide * 0.026
      ..shader = const LinearGradient(
        colors: [
          Color(0xFF22F4FF),
          Color(0xFF7F6DFF),
          Color(0xFFFF9BE7),
        ],
      ).createShader(rect);
    canvas.drawRRect(badge, rimPaint);

    final visor = RRect.fromRectAndRadius(
      Rect.fromLTWH(
        size.width * 0.22,
        size.height * 0.33,
        size.width * 0.56,
        size.height * 0.25,
      ),
      Radius.circular(shortSide * 0.13),
    );
    final visorPaint = Paint()
      ..shader = const LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [
          Color(0xFFFFFFFF),
          Color(0xFFE9FCFF),
          Color(0xFFD8DAFF),
        ],
      ).createShader(visor.outerRect);
    canvas.drawRRect(visor, visorPaint);

    final eyePaint = Paint()..color = const Color(0xFF030713);
    canvas.drawCircle(
      Offset(size.width * 0.42, size.height * 0.455),
      shortSide * 0.038,
      eyePaint,
    );
    canvas.drawCircle(
      Offset(size.width * 0.58, size.height * 0.455),
      shortSide * 0.038,
      eyePaint,
    );

    final core = RRect.fromRectAndRadius(
      Rect.fromLTWH(
        size.width * 0.30,
        size.height * 0.66,
        size.width * 0.40,
        size.height * 0.08,
      ),
      Radius.circular(shortSide * 0.04),
    );
    canvas.drawRRect(
      core,
      Paint()
        ..shader = const LinearGradient(
          colors: [
            Color(0xFF22F4FF),
            Color(0xFF7F6DFF),
            Color(0xFFFF9BE7),
          ],
        ).createShader(core.outerRect),
    );

    final sparkPaint = Paint()
      ..color = const Color(0xFF22F4FF).withValues(alpha: 0.88)
      ..strokeWidth = shortSide * 0.018
      ..strokeCap = StrokeCap.round;
    final sparkCenter = Offset(size.width * 0.78, size.height * 0.25);
    canvas.drawLine(
      sparkCenter + Offset(-shortSide * 0.08, 0),
      sparkCenter + Offset(shortSide * 0.08, 0),
      sparkPaint,
    );
    canvas.drawLine(
      sparkCenter + Offset(0, -shortSide * 0.08),
      sparkCenter + Offset(0, shortSide * 0.08),
      sparkPaint,
    );
    canvas.drawCircle(
      Offset(size.width * 0.22, size.height * 0.74),
      shortSide * 0.025,
      Paint()..color = const Color(0xFFFF9BE7).withValues(alpha: 0.90),
    );
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}

class BrandMark extends StatelessWidget {
  const BrandMark({
    required this.size,
    this.radius = 18,
    super.key,
  });

  final double size;
  final double radius;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.30),
            blurRadius: 20,
            offset: const Offset(0, 10),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Image.asset(
        'assets/images/app_mark.jpg',
        fit: BoxFit.cover,
      ),
    );
  }
}

class CaptureLaunchPanel extends StatelessWidget {
  const CaptureLaunchPanel({
    required this.isLoading,
    required this.onCameraPressed,
    required this.onGalleryPressed,
    super.key,
  });

  final bool isLoading;
  final VoidCallback onCameraPressed;
  final VoidCallback onGalleryPressed;

  @override
  Widget build(BuildContext context) {
    return GlassPanel(
      padding: const EdgeInsets.all(12),
      child: Column(
        children: [
          const _CameraPreviewPlaceholder(),
          const SizedBox(height: 12),
          FlowCaptureButton(
            isLoading: isLoading,
            onPressed: onCameraPressed,
          ),
          const SizedBox(height: 8),
          OutlinedButton.icon(
            onPressed: isLoading ? null : onGalleryPressed,
            icon: const Icon(Icons.image_rounded),
            label: const Text('从相册选择'),
            style: OutlinedButton.styleFrom(
              foregroundColor: const Color(0xFFEAFBF7),
              side: BorderSide(color: Colors.white.withValues(alpha: 0.18)),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(18),
              ),
              minimumSize: const Size.fromHeight(46),
            ),
          ),
        ],
      ),
    );
  }
}

class _CameraPreviewPlaceholder extends StatefulWidget {
  const _CameraPreviewPlaceholder();

  @override
  State<_CameraPreviewPlaceholder> createState() =>
      _CameraPreviewPlaceholderState();
}

class _CameraPreviewPlaceholderState extends State<_CameraPreviewPlaceholder>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 5),
    )..repeat();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: BorderRadius.circular(24),
      child: SizedBox(
        height: 196,
        width: double.infinity,
        child: AnimatedBuilder(
          animation: _controller,
          builder: (context, _) {
            return Stack(
              fit: StackFit.expand,
              children: [
                DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      begin: Alignment.topLeft,
                      end: Alignment.bottomRight,
                      colors: [
                        const Color(0xFFBDFBFF).withValues(alpha: 0.18),
                        const Color(0xFF7F9DFF).withValues(alpha: 0.15),
                        const Color(0xFFFF8FC8).withValues(alpha: 0.14),
                        const Color(0xFFA9FF80).withValues(alpha: 0.12),
                        const Color(0xFF091629).withValues(alpha: 0.18),
                      ],
                      stops: const [0, 0.25, 0.52, 0.74, 1],
                    ),
                  ),
                ),
                CustomPaint(
                  painter: PhotoPortalPainter(progress: _controller.value),
                ),
                Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      SizedBox(
                        width: 102,
                        height: 72,
                        child: CameraOutlineMark(progress: _controller.value),
                      ),
                      const SizedBox(height: 8),
                      ShaderMask(
                        shaderCallback: (rect) => LinearGradient(
                          begin: Alignment(-1 + _controller.value * 2, -1),
                          end: Alignment(_controller.value * 2, 1),
                          colors: const [
                            Color(0xFFFFFFFF),
                            Color(0xFF8FFFF0),
                            Color(0xFFFFC1E1),
                            Color(0xFFFFE08A),
                            Color(0xFFFFFFFF),
                          ],
                        ).createShader(rect),
                        child: const Text(
                          '你想要的都能拍',
                          style: TextStyle(
                            color: Colors.white,
                            fontSize: 16,
                            fontWeight: FontWeight.w900,
                            shadows: [
                              Shadow(
                                color: Color(0xAA071735),
                                blurRadius: 16,
                                offset: Offset(0, 5),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}

class PhotoPortalPainter extends CustomPainter {
  PhotoPortalPainter({required this.progress});

  final double progress;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;

    _drawRibbon(
      canvas,
      size,
      const Color(0xFF7EFFF0),
      0.10,
      0.46,
      0,
      0.22,
    );
    _drawRibbon(
      canvas,
      size,
      const Color(0xFFFF8FC8),
      0.18,
      0.58,
      0.36,
      0.16,
    );
    _drawRibbon(
      canvas,
      size,
      const Color(0xFFFFD36C),
      0.50,
      0.88,
      0.68,
      0.11,
    );

    final scanRect = Rect.fromCenter(
      center: Offset(size.width / 2, size.height / 2),
      width: size.width * 0.74,
      height: size.height * 0.62,
    );
    final framePaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.5
      ..shader = LinearGradient(
        begin: Alignment(-1 + progress * 2, -1),
        end: Alignment(progress * 2, 1),
        colors: [
          Colors.white.withValues(alpha: 0.14),
          const Color(0xFF92FFF1).withValues(alpha: 0.72),
          const Color(0xFFFFBFE3).withValues(alpha: 0.58),
          Colors.white.withValues(alpha: 0.14),
        ],
      ).createShader(scanRect);
    canvas.drawRRect(
      RRect.fromRectAndRadius(scanRect, const Radius.circular(30)),
      framePaint,
    );

    final cornerPaint = Paint()
      ..color = Colors.white.withValues(alpha: 0.58)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.2
      ..strokeCap = StrokeCap.round;
    const corner = 28.0;
    final left = scanRect.left + 12;
    final right = scanRect.right - 12;
    final top = scanRect.top + 12;
    final bottom = scanRect.bottom - 12;
    canvas.drawLine(Offset(left, top), Offset(left + corner, top), cornerPaint);
    canvas.drawLine(Offset(left, top), Offset(left, top + corner), cornerPaint);
    canvas.drawLine(
        Offset(right, top), Offset(right - corner, top), cornerPaint);
    canvas.drawLine(
        Offset(right, top), Offset(right, top + corner), cornerPaint);
    canvas.drawLine(
        Offset(left, bottom), Offset(left + corner, bottom), cornerPaint);
    canvas.drawLine(
        Offset(left, bottom), Offset(left, bottom - corner), cornerPaint);
    canvas.drawLine(
        Offset(right, bottom), Offset(right - corner, bottom), cornerPaint);
    canvas.drawLine(
        Offset(right, bottom), Offset(right, bottom - corner), cornerPaint);

    final local = (progress * 1.3) % 1;
    final start = Offset(size.width * (1.05 - local * 1.3), size.height * 0.18);
    final end = start + const Offset(-86, 32);
    final meteorPaint = Paint()
      ..shader = LinearGradient(
        colors: [
          Colors.white.withValues(alpha: 0),
          const Color(0xFFFFF2A8).withValues(alpha: 0.58),
          Colors.white.withValues(alpha: 0),
        ],
      ).createShader(Rect.fromPoints(start, end))
      ..strokeWidth = 1.4
      ..strokeCap = StrokeCap.round;
    canvas.drawLine(start, end, meteorPaint);

    final shade = Paint()
      ..shader = LinearGradient(
        begin: Alignment.bottomCenter,
        end: Alignment.topCenter,
        colors: [
          const Color(0xFF071735).withValues(alpha: 0.24),
          Colors.transparent,
        ],
      ).createShader(rect);
    canvas.drawRect(rect, shade);
  }

  void _drawRibbon(
    Canvas canvas,
    Size size,
    Color color,
    double top,
    double bottom,
    double phase,
    double opacity,
  ) {
    final wave = sin((progress + phase) * 2 * pi);
    final path = Path()
      ..moveTo(-size.width * 0.06, size.height * (top + wave * 0.04))
      ..cubicTo(
        size.width * 0.25,
        size.height * (top + 0.18),
        size.width * 0.62,
        size.height * (top - 0.12 + wave * 0.05),
        size.width * 1.04,
        size.height * (top + 0.12),
      )
      ..lineTo(size.width * 1.04, size.height * bottom)
      ..cubicTo(
        size.width * 0.72,
        size.height * (bottom - 0.10),
        size.width * 0.32,
        size.height * (bottom + 0.08 - wave * 0.04),
        -size.width * 0.06,
        size.height * (bottom - 0.07),
      )
      ..close();
    final paint = Paint()
      ..color = color.withValues(alpha: opacity)
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 28);
    canvas.drawPath(path, paint);
  }

  @override
  bool shouldRepaint(covariant PhotoPortalPainter oldDelegate) {
    return oldDelegate.progress != progress;
  }
}

class CameraOutlineMark extends StatelessWidget {
  const CameraOutlineMark({required this.progress, super.key});

  final double progress;

  @override
  Widget build(BuildContext context) {
    return CustomPaint(painter: CameraOutlinePainter(progress: progress));
  }
}

class CameraOutlinePainter extends CustomPainter {
  CameraOutlinePainter({required this.progress});

  final double progress;

  @override
  void paint(Canvas canvas, Size size) {
    final body = Rect.fromLTWH(
      size.width * 0.12,
      size.height * 0.26,
      size.width * 0.76,
      size.height * 0.52,
    );
    final bodyRRect = RRect.fromRectAndRadius(
      body,
      Radius.circular(size.height * 0.16),
    );
    final stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3.2
      ..shader = LinearGradient(
        begin: Alignment(-1 + progress * 2, -1),
        end: Alignment(progress * 2, 1),
        colors: const [
          Color(0xFFFFFFFF),
          Color(0xFF8FFFF0),
          Color(0xFFFFB8DF),
          Color(0xFFFFE18A),
          Color(0xFFFFFFFF),
        ],
      ).createShader(body);
    canvas.drawRRect(bodyRRect, stroke);

    final top = RRect.fromRectAndRadius(
      Rect.fromLTWH(
        size.width * 0.33,
        size.height * 0.16,
        size.width * 0.24,
        size.height * 0.18,
      ),
      Radius.circular(size.height * 0.07),
    );
    canvas.drawRRect(top, stroke);

    final lensCenter = Offset(size.width * 0.50, size.height * 0.52);
    final lensPaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3
      ..color = const Color(0xFFEFFFFB).withValues(alpha: 0.86);
    canvas.drawCircle(lensCenter, size.height * 0.16, lensPaint);
    canvas.drawCircle(
      lensCenter,
      size.height * (0.055 + 0.012 * sin(progress * 2 * pi)),
      Paint()..color = const Color(0xFF8FFFF0).withValues(alpha: 0.82),
    );

    final flashPaint = Paint()
      ..color = const Color(0xFFFFD982).withValues(alpha: 0.90);
    canvas.drawCircle(
      Offset(size.width * 0.72, size.height * 0.40),
      size.height * 0.035,
      flashPaint,
    );
  }

  @override
  bool shouldRepaint(covariant CameraOutlinePainter oldDelegate) {
    return oldDelegate.progress != progress;
  }
}

class FlowCaptureButton extends StatefulWidget {
  const FlowCaptureButton({
    required this.isLoading,
    required this.onPressed,
    super.key,
  });

  final bool isLoading;
  final VoidCallback onPressed;

  @override
  State<FlowCaptureButton> createState() => _FlowCaptureButtonState();
}

class _FlowCaptureButtonState extends State<FlowCaptureButton>
    with TickerProviderStateMixin {
  late final AnimationController _flow;
  late final AnimationController _burst;

  @override
  void initState() {
    super.initState();
    _flow = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 3),
    )..repeat();
    _burst = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 520),
    );
  }

  @override
  void dispose() {
    _flow.dispose();
    _burst.dispose();
    super.dispose();
  }

  void _handleTap() {
    if (widget.isLoading) return;
    _burst.forward(from: 0);
    widget.onPressed();
  }

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: double.infinity,
      height: 58,
      child: AnimatedBuilder(
        animation: Listenable.merge([_flow, _burst]),
        builder: (context, child) {
          return CustomPaint(
            painter: ButtonLightPainter(
              flow: _flow.value,
              burst: _burst.value,
            ),
            child: child,
          );
        },
        child: Material(
          color: Colors.transparent,
          borderRadius: BorderRadius.circular(22),
          child: InkWell(
            borderRadius: BorderRadius.circular(22),
            onTap: _handleTap,
            child: Center(
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  widget.isLoading
                      ? const SizedBox(
                          width: 20,
                          height: 20,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: Color(0xFF031614),
                          ),
                        )
                      : const Icon(
                          Icons.photo_camera_rounded,
                          color: Color(0xFF031614),
                        ),
                  const SizedBox(width: 10),
                  Text(
                    widget.isLoading ? '正在打开相机...' : '拍照检索',
                    style: const TextStyle(
                      color: Color(0xFF031614),
                      fontSize: 19,
                      fontWeight: FontWeight.w900,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class ButtonLightPainter extends CustomPainter {
  ButtonLightPainter({required this.flow, required this.burst});

  final double flow;
  final double burst;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final rrect = RRect.fromRectAndRadius(rect, const Radius.circular(22));
    final paint = Paint()
      ..shader = LinearGradient(
        begin: Alignment(-1 + flow * 2, -1),
        end: Alignment(flow * 2, 1),
        colors: const [
          Color(0xFF8DFFF1),
          Color(0xFF87B8FF),
          Color(0xFFFF8FC8),
          Color(0xFFFFD36C),
          Color(0xFFA6FF80),
          Color(0xFF8DFFF1),
        ],
      ).createShader(rect);
    canvas.drawRRect(rrect, paint);

    final shine = Paint()
      ..shader = LinearGradient(
        colors: [
          Colors.white.withValues(alpha: 0),
          Colors.white.withValues(alpha: 0.46),
          Colors.white.withValues(alpha: 0),
        ],
      ).createShader(
        Rect.fromLTWH(
            size.width * (flow - 0.35), 0, size.width * 0.45, size.height),
      );
    canvas.save();
    canvas.clipRRect(rrect);
    canvas.translate(size.width * (flow * 1.4 - 0.25), 0);
    canvas.rotate(-0.22);
    canvas.drawRect(
      Rect.fromLTWH(-12, -size.height, size.width * 0.22, size.height * 3),
      shine,
    );
    canvas.restore();

    canvas.save();
    canvas.clipRRect(rrect);
    for (var i = 0; i < 3; i += 1) {
      final local = (flow + i * 0.32) % 1;
      final fade = sin(local * pi).clamp(0.0, 1.0).toDouble();
      final start = Offset(
        size.width * (1.10 - local * 1.34),
        size.height * (0.20 + i * 0.22),
      );
      final end = start + Offset(-44 - i * 5, 13 + i * 4);
      final cometPaint = Paint()
        ..shader = LinearGradient(
          colors: [
            Colors.white.withValues(alpha: 0),
            Colors.white.withValues(alpha: 0.54 * fade),
            Colors.white.withValues(alpha: 0),
          ],
        ).createShader(Rect.fromPoints(start, end))
        ..strokeWidth = 1.15
        ..strokeCap = StrokeCap.round;
      canvas.drawLine(start, end, cometPaint);
      canvas.drawCircle(
        start,
        1.25,
        Paint()..color = Colors.white.withValues(alpha: 0.56 * fade),
      );
    }
    canvas.restore();

    if (burst > 0 && burst < 1) {
      final burstPaint = Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2
        ..color = Colors.white.withValues(alpha: (1 - burst) * 0.45);
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          rect.inflate(12 * burst),
          Radius.circular(22 + 12 * burst),
        ),
        burstPaint,
      );
    }
  }

  @override
  bool shouldRepaint(covariant ButtonLightPainter oldDelegate) {
    return oldDelegate.flow != flow || oldDelegate.burst != burst;
  }
}

class _ResultTopBar extends StatelessWidget {
  const _ResultTopBar({required this.title, required this.onBack});

  final String title;
  final VoidCallback onBack;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        GlassIconButton(icon: Icons.arrow_back_rounded, onPressed: onBack),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            title,
            style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w900),
          ),
        ),
        const RobotLogo(size: 42),
      ],
    );
  }
}

class VoiceCommandPanel extends StatelessWidget {
  const VoiceCommandPanel({
    required this.isListening,
    required this.title,
    required this.subtitle,
    required this.onPressed,
    this.compact = false,
    super.key,
  });

  final bool isListening;
  final String title;
  final String subtitle;
  final VoidCallback onPressed;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    return GlassPanel(
      padding:
          EdgeInsets.fromLTRB(14, compact ? 10 : 12, 14, compact ? 10 : 12),
      child: Row(
        children: [
          VoiceInputButton(
            isListening: isListening,
            onPressed: onPressed,
            size: compact ? 50 : 62,
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  isListening ? '正在听你描述...' : title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: compact
                        ? const Color(0xFFFDF7EC)
                        : const Color(0xFFEFFFFB),
                    fontSize: compact ? 14.5 : 16,
                    fontWeight: FontWeight.w900,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  subtitle,
                  maxLines: compact ? 1 : 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: Colors.white.withValues(alpha: 0.72),
                    fontSize: compact ? 11.5 : 12.5,
                    height: 1.24,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          Icon(
            Icons.arrow_forward_rounded,
            color: Colors.white.withValues(alpha: 0.70),
            size: 20,
          ),
        ],
      ),
    );
  }
}

class PromptDock extends StatelessWidget {
  const PromptDock({
    required this.controller,
    required this.hintText,
    this.focusNode,
    this.onSubmit,
    this.onVoicePressed,
    this.isListening = false,
    this.prominent = false,
    super.key,
  });

  final TextEditingController controller;
  final String hintText;
  final FocusNode? focusNode;
  final VoidCallback? onSubmit;
  final VoidCallback? onVoicePressed;
  final bool isListening;
  final bool prominent;

  @override
  Widget build(BuildContext context) {
    final textField = TextField(
      controller: controller,
      focusNode: focusNode,
      minLines: prominent ? 2 : 1,
      maxLines: prominent ? 4 : 3,
      textInputAction:
          onSubmit == null ? TextInputAction.done : TextInputAction.send,
      onSubmitted: (_) => onSubmit?.call(),
      style: TextStyle(
        color: prominent ? const Color(0xFF16253B) : Colors.white,
        fontSize: prominent ? 16.5 : 15,
        height: 1.32,
        fontWeight: FontWeight.w700,
      ),
      decoration: InputDecoration(
        hintText: hintText,
        hintStyle: TextStyle(
          color: prominent ? const Color(0xFF68778B) : const Color(0xFFA9C7C1),
        ),
        border: InputBorder.none,
        isDense: true,
      ),
    );

    if (prominent) {
      return Container(
        constraints: const BoxConstraints(minHeight: 104),
        padding: const EdgeInsets.fromLTRB(16, 14, 12, 14),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: 0.90),
          borderRadius: BorderRadius.circular(24),
          border: Border.all(color: Colors.white.withValues(alpha: 0.65)),
          boxShadow: [
            BoxShadow(
              color: const Color(0xFF0A1330).withValues(alpha: 0.20),
              blurRadius: 30,
              offset: const Offset(0, 18),
            ),
            BoxShadow(
              color: const Color(0xFF8DFFF1).withValues(alpha: 0.12),
              blurRadius: 26,
            ),
          ],
        ),
        child: Row(
          children: [
            Container(
              width: 42,
              height: 42,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: const Color(0xFFEBF7FF),
                border: Border.all(color: const Color(0xFFD8ECFF)),
              ),
              child: const Icon(
                Icons.chat_bubble_rounded,
                color: Color(0xFF34618A),
                size: 21,
              ),
            ),
            const SizedBox(width: 12),
            Expanded(child: textField),
            const SizedBox(width: 10),
            if (onVoicePressed != null)
              VoiceInputButton(
                isListening: isListening,
                onPressed: onVoicePressed!,
              ),
            if (onSubmit != null) ...[
              const SizedBox(width: 8),
              SubmitPromptButton(
                onPressed: onSubmit!,
                compact: false,
              ),
            ],
          ],
        ),
      );
    }

    return GlassPanel(
      padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
      child: Row(
        children: [
          const Icon(Icons.chat_bubble_rounded, color: Color(0xFF95FFE0)),
          const SizedBox(width: 10),
          Expanded(child: textField),
          const SizedBox(width: 8),
          if (onVoicePressed != null)
            VoiceInputButton(
              isListening: isListening,
              onPressed: onVoicePressed!,
            ),
          if (onSubmit != null)
            SubmitPromptButton(
              onPressed: onSubmit!,
              compact: true,
            ),
        ],
      ),
    );
  }
}

class SubmitPromptButton extends StatelessWidget {
  const SubmitPromptButton({
    required this.onPressed,
    required this.compact,
    super.key,
  });

  final VoidCallback onPressed;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: const Color(0xFF89FFE3),
      borderRadius: BorderRadius.circular(compact ? 18 : 22),
      child: InkWell(
        borderRadius: BorderRadius.circular(compact ? 18 : 22),
        onTap: onPressed,
        child: SizedBox(
          height: compact ? 44 : 54,
          width: compact ? 72 : 78,
          child: const Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(
                Icons.send_rounded,
                color: Color(0xFF031614),
                size: 17,
              ),
              SizedBox(width: 4),
              Text(
                '提交',
                style: TextStyle(
                  color: Color(0xFF031614),
                  fontSize: 13,
                  fontWeight: FontWeight.w900,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class VoiceInputButton extends StatefulWidget {
  const VoiceInputButton({
    required this.onPressed,
    this.isListening = false,
    this.size = 60,
    super.key,
  });

  final VoidCallback onPressed;
  final bool isListening;
  final double size;

  @override
  State<VoiceInputButton> createState() => _VoiceInputButtonState();
}

class _VoiceInputButtonState extends State<VoiceInputButton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _pulse;

  @override
  void initState() {
    super.initState();
    _pulse = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1800),
    )..repeat();
  }

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: widget.size,
      height: widget.size,
      child: AnimatedBuilder(
        animation: _pulse,
        builder: (context, child) {
          return CustomPaint(
            painter: VoicePulsePainter(
              progress: _pulse.value,
              isListening: widget.isListening,
            ),
            child: child,
          );
        },
        child: Material(
          color: Colors.transparent,
          shape: const CircleBorder(),
          child: InkWell(
            customBorder: const CircleBorder(),
            onTap: widget.onPressed,
            child: Center(
              child: Icon(
                widget.isListening
                    ? Icons.graphic_eq_rounded
                    : Icons.mic_rounded,
                color: const Color(0xFF0E2439),
                size: widget.isListening ? 32 : 30,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class VoicePulsePainter extends CustomPainter {
  VoicePulsePainter({required this.progress, required this.isListening});

  final double progress;
  final bool isListening;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final center = rect.center;
    final radius = min(size.width, size.height) / 2;
    final activePulse =
        isListening ? (0.34 + 0.20 * sin(progress * 2 * pi)) : 0.22;

    final halo = Paint()
      ..color = const Color(0xFF8DFFF1).withValues(
        alpha: activePulse * (1 - progress * 0.45),
      );
    canvas.drawCircle(center, radius * (0.78 + progress * 0.28), halo);

    final button = Paint()
      ..shader = LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [
          const Color(0xFFFFF1C7),
          const Color(0xFF8DFFF1),
          isListening ? const Color(0xFFFF8FC8) : const Color(0xFFA8B7FF),
        ],
      ).createShader(rect);
    canvas.drawCircle(center, radius * 0.74, button);

    final shine = Paint()
      ..shader = RadialGradient(
        center: const Alignment(-0.45, -0.55),
        radius: 0.8,
        colors: [
          Colors.white.withValues(alpha: 0.64),
          Colors.white.withValues(alpha: 0),
        ],
      ).createShader(rect);
    canvas.drawCircle(center, radius * 0.74, shine);
  }

  @override
  bool shouldRepaint(covariant VoicePulsePainter oldDelegate) {
    return oldDelegate.progress != progress ||
        oldDelegate.isListening != isListening;
  }
}

class QuickPromptRow extends StatelessWidget {
  const QuickPromptRow({required this.onSelected, super.key});

  final ValueChanged<String> onSelected;

  @override
  Widget build(BuildContext context) {
    const prompts = ['500以内', '只看有货', '先看最低价'];
    return Wrap(
      spacing: 7,
      runSpacing: 7,
      children: [
        for (final prompt in prompts)
          ActionChip(
            avatar: const Icon(
              Icons.auto_awesome_rounded,
              size: 13,
              color: Color(0xFFE6B95D),
            ),
            label: Text(prompt),
            onPressed: () => onSelected(prompt),
            visualDensity: VisualDensity.compact,
            materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
            labelPadding: const EdgeInsets.only(right: 4),
            backgroundColor: const Color(0xFFFFE7A8).withValues(alpha: 0.16),
            side: BorderSide(
              color: const Color(0xFFFFE7A8).withValues(alpha: 0.32),
            ),
            labelStyle: const TextStyle(
              color: Color(0xFFFFE7A8),
              fontSize: 11.5,
              fontWeight: FontWeight.w800,
            ),
            shape:
                RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
          ),
      ],
    );
  }
}

class ResultAssistantRecommendations extends StatelessWidget {
  const ResultAssistantRecommendations({
    required this.imageFile,
    required this.onPromptSelected,
    super.key,
  });

  final File? imageFile;
  final ValueChanged<String> onPromptSelected;

  @override
  Widget build(BuildContext context) {
    return GlassPanel(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const RobotLogo(size: 40),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  imageFile == null
                      ? '我会按你的语音描述先找候选，也顺手给出搭配建议。'
                      : '我先给你找同款，也顺手挑了几条穿搭灵感。',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: Colors.white.withValues(alpha: 0.94),
                    fontSize: 13.5,
                    height: 1.28,
                    fontWeight: FontWeight.w800,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          SizedBox(
            height: 102,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              itemBuilder: (context, index) => StyleRecommendationCard(
                recommendation: styleRecommendations[index],
                imageFile: index == 0 ? imageFile : null,
                onTap: () =>
                    onPromptSelected(styleRecommendations[index].prompt),
              ),
              separatorBuilder: (_, __) => const SizedBox(width: 10),
              itemCount: styleRecommendations.length,
            ),
          ),
        ],
      ),
    );
  }
}

class ShoeRequiredInfoPanel extends StatelessWidget {
  const ShoeRequiredInfoPanel({
    required this.selectedSize,
    required this.onSizeChanged,
    super.key,
  });

  final String? selectedSize;
  final ValueChanged<String?> onSizeChanged;

  static const shoeSizes = [
    '35',
    '36',
    '37',
    '38',
    '39',
    '40',
    '41',
    '42',
    '43',
    '44',
    '45',
    '46',
  ];

  @override
  Widget build(BuildContext context) {
    return GlassPanel(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      child: Row(
        children: [
          Container(
            width: 42,
            height: 42,
            decoration: BoxDecoration(
              color: const Color(0xFFFFE7A8).withValues(alpha: 0.16),
              borderRadius: BorderRadius.circular(16),
              border: Border.all(
                color: const Color(0xFFFFE7A8).withValues(alpha: 0.28),
              ),
            ),
            child: const Icon(
              Icons.straighten_rounded,
              color: Color(0xFFFFE7A8),
              size: 22,
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  '必备信息',
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w900),
                ),
                const SizedBox(height: 3),
                Text(
                  selectedSize == null
                      ? '先选择鞋码，后续会默认带入'
                      : '默认鞋码 $selectedSize，可随时修改',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: Colors.white.withValues(alpha: 0.68),
                    fontSize: 11.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 10),
          SizedBox(
            width: 92,
            child: DropdownButtonFormField<String>(
              initialValue: selectedSize,
              hint: const Text('鞋码'),
              isDense: true,
              dropdownColor: const Color(0xFF302645),
              iconEnabledColor: const Color(0xFFFFE7A8),
              style: const TextStyle(
                color: Color(0xFFFFF6D8),
                fontWeight: FontWeight.w900,
              ),
              decoration: InputDecoration(
                contentPadding:
                    const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
                filled: true,
                fillColor: Colors.white.withValues(alpha: 0.10),
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(15),
                  borderSide: BorderSide(
                    color: const Color(0xFFFFE7A8).withValues(alpha: 0.28),
                  ),
                ),
                enabledBorder: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(15),
                  borderSide: BorderSide(
                    color: const Color(0xFFFFE7A8).withValues(alpha: 0.28),
                  ),
                ),
              ),
              items: [
                for (final size in shoeSizes)
                  DropdownMenuItem(value: size, child: Text('$size 码')),
              ],
              onChanged: onSizeChanged,
            ),
          ),
        ],
      ),
    );
  }
}

class ProductListToolbar extends StatelessWidget {
  const ProductListToolbar({
    required this.sortMode,
    required this.filterSpec,
    required this.onSortPressed,
    required this.onPlatformPressed,
    required this.onFilterPressed,
    super.key,
  });

  final CandidateSortMode sortMode;
  final MvpFilterSpec filterSpec;
  final VoidCallback onSortPressed;
  final VoidCallback onPlatformPressed;
  final VoidCallback onFilterPressed;

  @override
  Widget build(BuildContext context) {
    final hint = switch (sortMode) {
      CandidateSortMode.match => '默认承接后端相似度排序，最像的先出现',
      CandidateSortMode.price => '已由前端按价格从低到高重排',
      CandidateSortMode.priceHigh => '已由前端按价格从高到低重排',
      CandidateSortMode.rating => '已由前端按评分从高到低重排',
      CandidateSortMode.delivery => '已由前端按预计送达时间重排',
    };

    return GlassPanel(
      padding: const EdgeInsets.fromLTRB(10, 10, 10, 9),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                ResultFilterButton(
                  icon: Icons.place_rounded,
                  label: '附近',
                  value: '当前城市',
                  active: false,
                  onPressed: () {},
                ),
                const SizedBox(width: 8),
                ResultFilterButton(
                  icon: Icons.storefront_rounded,
                  label: filterSpec.platform == null
                      ? '全部平台'
                      : platformDisplayName(filterSpec.platform!),
                  active: filterSpec.platform != null,
                  onPressed: onPlatformPressed,
                ),
                const SizedBox(width: 8),
                ResultFilterButton(
                  icon: sortMode.icon,
                  label: sortMode == CandidateSortMode.match
                      ? '智能排序'
                      : '${sortMode.label}优先',
                  active: sortMode != CandidateSortMode.match,
                  onPressed: onSortPressed,
                ),
                const SizedBox(width: 8),
                ResultFilterButton(
                  icon: Icons.filter_alt_rounded,
                  label: filterSpec.activeCount == 0
                      ? '筛选'
                      : '筛选 ${filterSpec.activeCount}',
                  active: filterSpec.activeCount > 0,
                  onPressed: onFilterPressed,
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),
          Text(
            hint,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: Colors.white.withValues(alpha: 0.66),
              fontSize: 11.5,
              height: 1.25,
              fontWeight: FontWeight.w700,
            ),
          ),
          if (filterSpec.labels.length > 1) ...[
            const SizedBox(height: 8),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                for (final label in filterSpec.labels.skip(1))
                  _MiniTag(icon: Icons.check_rounded, label: label),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class ResultFilterButton extends StatelessWidget {
  const ResultFilterButton({
    required this.icon,
    required this.label,
    required this.active,
    required this.onPressed,
    this.value,
    super.key,
  });

  final IconData icon;
  final String label;
  final String? value;
  final bool active;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final color = active ? const Color(0xFFFF7A2F) : Colors.white;
    return Material(
      color: active
          ? const Color(0xFFFF7A2F).withValues(alpha: 0.15)
          : Colors.white.withValues(alpha: 0.09),
      borderRadius: BorderRadius.circular(15),
      child: InkWell(
        onTap: onPressed,
        borderRadius: BorderRadius.circular(15),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(15),
            border: Border.all(
              color: active
                  ? const Color(0xFFFF7A2F).withValues(alpha: 0.55)
                  : Colors.white.withValues(alpha: 0.14),
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 16, color: color),
              const SizedBox(width: 5),
              Text(
                value == null ? label : '$label $value',
                style: TextStyle(
                  color: color,
                  fontSize: 12,
                  fontWeight: FontWeight.w900,
                ),
              ),
              const SizedBox(width: 2),
              Icon(Icons.keyboard_arrow_down_rounded, size: 16, color: color),
            ],
          ),
        ),
      ),
    );
  }
}

class SortModeSheet extends StatelessWidget {
  const SortModeSheet({required this.current, super.key});

  final CandidateSortMode current;

  @override
  Widget build(BuildContext context) {
    final options = [
      CandidateSortMode.match,
      CandidateSortMode.price,
      CandidateSortMode.priceHigh,
      CandidateSortMode.rating,
      CandidateSortMode.delivery,
    ];
    return FilterBottomSheetFrame(
      title: '智能排序',
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final mode in options)
            ListTile(
              contentPadding: EdgeInsets.zero,
              leading: Icon(
                mode.icon,
                color: mode == current
                    ? const Color(0xFFFF7A2F)
                    : Colors.white.withValues(alpha: 0.72),
              ),
              title: Text(_sortSheetTitle(mode)),
              subtitle: Text(
                _sortSheetSubtitle(mode),
                style: TextStyle(
                  color: Colors.white.withValues(alpha: 0.55),
                  fontSize: 12,
                ),
              ),
              trailing: mode == current
                  ? const Icon(Icons.check_circle_rounded,
                      color: Color(0xFFFF7A2F))
                  : null,
              onTap: () => Navigator.of(context).pop(mode),
            ),
        ],
      ),
    );
  }

  String _sortSheetTitle(CandidateSortMode mode) {
    return switch (mode) {
      CandidateSortMode.match => '相似度优先',
      CandidateSortMode.price => '低价优先',
      CandidateSortMode.priceHigh => '高价优先',
      CandidateSortMode.rating => '好评优先',
      CandidateSortMode.delivery => '送达优先',
    };
  }

  String _sortSheetSubtitle(CandidateSortMode mode) {
    return switch (mode) {
      CandidateSortMode.match => '沿用后端标签 + 图像检索排序',
      CandidateSortMode.price => '前端按价格从低到高重排',
      CandidateSortMode.priceHigh => '前端按价格从高到低重排',
      CandidateSortMode.rating => '优先展示评分更高的商品',
      CandidateSortMode.delivery => '优先展示预计更快送达的商品',
    };
  }
}

class PlatformFilterSheet extends StatelessWidget {
  const PlatformFilterSheet({required this.current, super.key});

  final String? current;

  @override
  Widget build(BuildContext context) {
    const platforms = ['taobao', 'tmall', 'jd', 'dewu', 'pdd', 'douyin'];
    return FilterBottomSheetFrame(
      title: '选择平台',
      child: Wrap(
        spacing: 10,
        runSpacing: 10,
        children: [
          PlatformChoiceTile(
            platform: null,
            label: '全部平台',
            selected: current == null,
            onTap: () => Navigator.of(context).pop('__clear__'),
          ),
          for (final platform in platforms)
            PlatformChoiceTile(
              platform: platform,
              label: platformDisplayName(platform),
              selected: current == platform,
              onTap: () => Navigator.of(context).pop(platform),
            ),
        ],
      ),
    );
  }
}

class PlatformChoiceTile extends StatelessWidget {
  const PlatformChoiceTile({
    required this.platform,
    required this.label,
    required this.selected,
    required this.onTap,
    super.key,
  });

  final String? platform;
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final accent = platform == null
        ? const Color(0xFFFF7A2F)
        : platformAccentColor(platform!);
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(18),
      child: Container(
        width: 104,
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
        decoration: BoxDecoration(
          color: selected
              ? accent.withValues(alpha: 0.18)
              : Colors.white.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(18),
          border: Border.all(
            color: selected
                ? accent.withValues(alpha: 0.65)
                : Colors.white.withValues(alpha: 0.12),
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (platform == null)
              Icon(Icons.all_inclusive_rounded, size: 20, color: accent)
            else
              PlatformLogoBadge(platform: platform!, size: 22),
            const SizedBox(width: 7),
            Flexible(
              child: Text(
                label,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w900,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class AdvancedFilterSheet extends StatefulWidget {
  const AdvancedFilterSheet({required this.initial, super.key});

  final MvpFilterSpec initial;

  @override
  State<AdvancedFilterSheet> createState() => _AdvancedFilterSheetState();
}

class _AdvancedFilterSheetState extends State<AdvancedFilterSheet> {
  late RangeValues _priceRange;
  late bool _stockOnly;
  String? _brand;
  String? _shopType;
  String? _platform;

  @override
  void initState() {
    super.initState();
    _priceRange = RangeValues(
      widget.initial.priceMin ?? 0,
      widget.initial.priceMax ?? 1500,
    );
    _stockOnly = widget.initial.stockOnly;
    _brand = widget.initial.brand;
    _shopType = widget.initial.shopType;
    _platform = widget.initial.platform;
  }

  @override
  Widget build(BuildContext context) {
    final bottomPadding = MediaQuery.of(context).padding.bottom;
    return FilterBottomSheetFrame(
      title: '筛选',
      bottomPadding: bottomPadding,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const _FilterSectionTitle('平台'),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final platform in const [
                null,
                'taobao',
                'tmall',
                'jd',
                'dewu',
                'pdd',
                'douyin',
              ])
                FilterSelectChip(
                  label:
                      platform == null ? '全部' : platformDisplayName(platform),
                  selected: _platform == platform,
                  onSelected: () => setState(() => _platform = platform),
                ),
            ],
          ),
          const SizedBox(height: 18),
          const _FilterSectionTitle('品牌'),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final brand in popularShoeBrands)
                FilterSelectChip(
                  label: brand,
                  selected: _brand == brand,
                  onSelected: () => setState(() {
                    _brand = _brand == brand ? null : brand;
                  }),
                ),
            ],
          ),
          const SizedBox(height: 18),
          const _FilterSectionTitle('价格区间'),
          Row(
            children: [
              Text(
                '¥${_priceRange.start.round()}',
                style: const TextStyle(
                  color: Color(0xFFFF7A2F),
                  fontSize: 16,
                  fontWeight: FontWeight.w900,
                ),
              ),
              const Spacer(),
              Text(
                _priceRange.end >= 1500
                    ? '¥1500+'
                    : '¥${_priceRange.end.round()}',
                style: const TextStyle(
                  color: Color(0xFFFF7A2F),
                  fontSize: 16,
                  fontWeight: FontWeight.w900,
                ),
              ),
            ],
          ),
          RangeSlider(
            values: _priceRange,
            min: 0,
            max: 1500,
            divisions: 30,
            activeColor: const Color(0xFFFF5B22),
            inactiveColor: Colors.white.withValues(alpha: 0.15),
            onChanged: (value) => setState(() => _priceRange = value),
          ),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final range in const [
                (0.0, 300.0, '300元以下'),
                (300.0, 600.0, '300-600元'),
                (600.0, 1000.0, '600-1000元'),
                (1000.0, 1500.0, '1000元以上'),
              ])
                FilterSelectChip(
                  label: range.$3,
                  selected: _priceRange.start == range.$1 &&
                      _priceRange.end == range.$2,
                  onSelected: () => setState(
                    () => _priceRange = RangeValues(range.$1, range.$2),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 18),
          const _FilterSectionTitle('店铺与服务'),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final shopType in const ['旗舰店', '官方店', '授权店'])
                FilterSelectChip(
                  label: shopType,
                  selected: _shopType == shopType,
                  onSelected: () => setState(() {
                    _shopType = _shopType == shopType ? null : shopType;
                  }),
                ),
              FilterSelectChip(
                label: '只看有货',
                selected: _stockOnly,
                onSelected: () => setState(() => _stockOnly = !_stockOnly),
              ),
            ],
          ),
          const SizedBox(height: 22),
          Row(
            children: [
              Expanded(
                child: OutlinedButton(
                  onPressed: () {
                    setState(() {
                      _priceRange = const RangeValues(0, 1500);
                      _stockOnly = false;
                      _brand = null;
                      _shopType = null;
                      _platform = null;
                    });
                  },
                  child: const Text('重置'),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: FilledButton(
                  onPressed: () {
                    Navigator.of(context).pop(
                      MvpFilterSpec(
                        priceMin:
                            _priceRange.start <= 0 ? null : _priceRange.start,
                        priceMax:
                            _priceRange.end >= 1500 ? null : _priceRange.end,
                        stockOnly: _stockOnly,
                        platform: _platform,
                        brand: _brand,
                        shopType: _shopType,
                        cheapestFirst: widget.initial.cheapestFirst,
                      ),
                    );
                  },
                  style: FilledButton.styleFrom(
                    backgroundColor: const Color(0xFFFF5B22),
                    foregroundColor: Colors.white,
                  ),
                  child: const Text('完成'),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class FilterBottomSheetFrame extends StatelessWidget {
  const FilterBottomSheetFrame({
    required this.title,
    required this.child,
    this.bottomPadding = 0,
    super.key,
  });

  final String title;
  final Widget child;
  final double bottomPadding;

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: const BorderRadius.vertical(top: Radius.circular(28)),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 20, sigmaY: 20),
        child: Container(
          constraints: BoxConstraints(
            maxHeight: MediaQuery.of(context).size.height * 0.82,
          ),
          padding: EdgeInsets.fromLTRB(18, 12, 18, 18 + bottomPadding),
          decoration: BoxDecoration(
            color: const Color(0xFF11101A).withValues(alpha: 0.96),
            border: Border(
              top: BorderSide(color: Colors.white.withValues(alpha: 0.14)),
            ),
          ),
          child: SingleChildScrollView(
            child: SafeArea(
              top: false,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Center(
                    child: Container(
                      width: 42,
                      height: 4,
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.28),
                        borderRadius: BorderRadius.circular(999),
                      ),
                    ),
                  ),
                  const SizedBox(height: 16),
                  Text(
                    title,
                    style: const TextStyle(
                      fontSize: 20,
                      fontWeight: FontWeight.w900,
                    ),
                  ),
                  const SizedBox(height: 14),
                  child,
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _FilterSectionTitle extends StatelessWidget {
  const _FilterSectionTitle(this.title);

  final String title;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 9),
      child: Text(
        title,
        style: const TextStyle(
          fontSize: 15,
          fontWeight: FontWeight.w900,
          color: Color(0xFFFFF4E6),
        ),
      ),
    );
  }
}

class FilterSelectChip extends StatelessWidget {
  const FilterSelectChip({
    required this.label,
    required this.selected,
    required this.onSelected,
    super.key,
  });

  final String label;
  final bool selected;
  final VoidCallback onSelected;

  @override
  Widget build(BuildContext context) {
    return ChoiceChip(
      selected: selected,
      onSelected: (_) => onSelected(),
      label: Text(label),
      showCheckmark: false,
      selectedColor: const Color(0xFFFF5B22).withValues(alpha: 0.22),
      backgroundColor: Colors.white.withValues(alpha: 0.08),
      side: BorderSide(
        color: selected
            ? const Color(0xFFFF7A2F).withValues(alpha: 0.72)
            : Colors.white.withValues(alpha: 0.12),
      ),
      labelStyle: TextStyle(
        color: selected ? const Color(0xFFFFA65C) : Colors.white,
        fontWeight: FontWeight.w900,
      ),
    );
  }
}

class StyleRecommendationCard extends StatelessWidget {
  const StyleRecommendationCard({
    required this.recommendation,
    required this.onTap,
    this.imageFile,
    super.key,
  });

  final StyleRecommendation recommendation;
  final File? imageFile;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 232,
      child: Material(
        color: Colors.transparent,
        borderRadius: BorderRadius.circular(22),
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(22),
          child: Ink(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: Colors.white.withValues(alpha: 0.16),
              borderRadius: BorderRadius.circular(22),
              border: Border.all(color: Colors.white.withValues(alpha: 0.20)),
            ),
            child: Row(
              children: [
                ClipRRect(
                  borderRadius: BorderRadius.circular(17),
                  child: SizedBox(
                    width: 74,
                    height: 80,
                    child: imageFile == null
                        ? RecommendationThumbnail(
                            colors: recommendation.colors,
                            icon: recommendation.icon,
                          )
                        : Image.file(imageFile!, fit: BoxFit.cover),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        recommendation.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 13.5,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        recommendation.copy,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: Colors.white.withValues(alpha: 0.82),
                          fontSize: 11.5,
                          height: 1.25,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const Spacer(),
                      Row(
                        children: [
                          Icon(
                            Icons.auto_awesome_rounded,
                            size: 14,
                            color: recommendation.colors.last,
                          ),
                          const SizedBox(width: 4),
                          Expanded(
                            child: Text(
                              recommendation.action,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                color: recommendation.colors.last,
                                fontSize: 11,
                                fontWeight: FontWeight.w900,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class RecommendationThumbnail extends StatelessWidget {
  const RecommendationThumbnail({
    required this.colors,
    required this.icon,
    super.key,
  });

  final List<Color> colors;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Stack(
      fit: StackFit.expand,
      children: [
        DecoratedBox(
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: colors,
            ),
          ),
        ),
        CustomPaint(painter: ThumbnailGrainPainter(color: colors.last)),
        Center(
          child:
              Icon(icon, color: Colors.white.withValues(alpha: 0.90), size: 30),
        ),
      ],
    );
  }
}

class ThumbnailGrainPainter extends CustomPainter {
  ThumbnailGrainPainter({required this.color});

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()..color = Colors.white.withValues(alpha: 0.18);
    for (var i = 0; i < 12; i += 1) {
      final x = size.width * ((i * 37) % 100) / 100;
      final y = size.height * ((i * 53) % 100) / 100;
      canvas.drawCircle(Offset(x, y), 1.0 + (i % 3) * 0.7, paint);
    }
    final glow = Paint()
      ..shader = RadialGradient(
        center: const Alignment(0.62, -0.48),
        radius: 0.84,
        colors: [color.withValues(alpha: 0.30), color.withValues(alpha: 0)],
      ).createShader(Offset.zero & size);
    canvas.drawRect(Offset.zero & size, glow);
  }

  @override
  bool shouldRepaint(covariant ThumbnailGrainPainter oldDelegate) {
    return oldDelegate.color != color;
  }
}

class SessionStatusPanel extends StatelessWidget {
  const SessionStatusPanel({
    required this.sessionId,
    required this.turnCount,
    required this.filterSpec,
    required this.candidateCount,
    required this.lastPrompt,
    super.key,
  });

  final String sessionId;
  final int turnCount;
  final MvpFilterSpec filterSpec;
  final int candidateCount;
  final String lastPrompt;

  @override
  Widget build(BuildContext context) {
    final labels = filterSpec.labels;
    return GlassPanel(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 38,
                height: 38,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: const LinearGradient(
                    colors: [Color(0xFF8DFFF1), Color(0xFFA8B7FF)],
                  ),
                  boxShadow: [
                    BoxShadow(
                      color: const Color(0xFF8DFFF1).withValues(alpha: 0.20),
                      blurRadius: 22,
                    ),
                  ],
                ),
                child: const Icon(
                  Icons.hub_rounded,
                  color: Color(0xFF0E2439),
                  size: 20,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      turnCount == 0 ? '本地候选池已建立' : '已收敛 $turnCount 轮',
                      style: const TextStyle(
                        fontSize: 15.5,
                        fontWeight: FontWeight.w900,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '$sessionId · $candidateCount 个候选',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: Color(0xFFB7D8D2),
                        fontSize: 11.5,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ],
                ),
              ),
              const _SoftChip(
                icon: Icons.offline_bolt_rounded,
                label: '演示数据',
                color: Color(0xFFFFD37B),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final label in labels)
                _MiniTag(icon: Icons.check_circle_rounded, label: label),
            ],
          ),
          if (lastPrompt.isNotEmpty) ...[
            const SizedBox(height: 10),
            Text(
              '最新要求：$lastPrompt',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                color: Color(0xFFE4FFF9),
                fontSize: 12.5,
                height: 1.35,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class DemoSuggestion {
  const DemoSuggestion({
    required this.title,
    required this.reason,
    required this.prompt,
    required this.icon,
    required this.color,
  });

  final String title;
  final String reason;
  final String prompt;
  final IconData icon;
  final Color color;
}

class MvpSuggestionStrip extends StatelessWidget {
  const MvpSuggestionStrip({
    required this.suggestions,
    required this.onSelected,
    super.key,
  });

  final List<DemoSuggestion> suggestions;
  final ValueChanged<DemoSuggestion> onSelected;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text(
          '下一步建议',
          style: TextStyle(fontSize: 18, fontWeight: FontWeight.w900),
        ),
        const SizedBox(height: 10),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            children: [
              for (final suggestion in suggestions) ...[
                MvpSuggestionCard(
                  suggestion: suggestion,
                  onPressed: () => onSelected(suggestion),
                ),
                const SizedBox(width: 10),
              ],
            ],
          ),
        ),
      ],
    );
  }
}

class MvpSuggestionCard extends StatelessWidget {
  const MvpSuggestionCard({
    required this.suggestion,
    required this.onPressed,
    super.key,
  });

  final DemoSuggestion suggestion;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 154,
      child: Material(
        color: Colors.transparent,
        borderRadius: BorderRadius.circular(22),
        child: InkWell(
          borderRadius: BorderRadius.circular(22),
          onTap: onPressed,
          child: Ink(
            padding: const EdgeInsets.all(13),
            decoration: BoxDecoration(
              color: suggestion.color.withValues(alpha: 0.13),
              borderRadius: BorderRadius.circular(22),
              border: Border.all(
                color: suggestion.color.withValues(alpha: 0.28),
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(suggestion.icon, color: suggestion.color, size: 22),
                const SizedBox(height: 10),
                Text(
                  suggestion.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    color: Color(0xFFF4FFFD),
                    fontSize: 14,
                    fontWeight: FontWeight.w900,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  suggestion.reason,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    color: Color(0xFFC5E4DF),
                    fontSize: 11.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class ComparisonPoolPanel extends StatelessWidget {
  const ComparisonPoolPanel({
    required this.candidates,
    required this.onRemove,
    super.key,
  });

  final List<DemoCandidate> candidates;
  final ValueChanged<DemoCandidate> onRemove;

  @override
  Widget build(BuildContext context) {
    final hasPair = candidates.length >= 2;
    return GlassPanel(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.compare_arrows_rounded,
                  color: Color(0xFF8BFFD9)),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  hasPair ? '对比池' : '已加入 1 个，继续选一个商品对比',
                  style: const TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w900,
                  ),
                ),
              ),
              _SoftChip(
                icon: Icons.inventory_2_rounded,
                label: '${candidates.length}/2',
                color: const Color(0xFFFFE7A8),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final candidate in candidates)
                SelectedCompareChip(
                  candidate: candidate,
                  onRemove: () => onRemove(candidate),
                ),
            ],
          ),
          if (hasPair) ...[
            const SizedBox(height: 14),
            CompareTable(left: candidates[0], right: candidates[1]),
          ],
        ],
      ),
    );
  }
}

class SelectedCompareChip extends StatelessWidget {
  const SelectedCompareChip({
    required this.candidate,
    required this.onRemove,
    super.key,
  });

  final DemoCandidate candidate;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 7),
      decoration: BoxDecoration(
        color: candidate.accentColor.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(16),
        border:
            Border.all(color: candidate.accentColor.withValues(alpha: 0.30)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(Icons.directions_run_rounded,
              size: 15, color: candidate.accentColor),
          const SizedBox(width: 5),
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 150),
            child: Text(
              candidate.title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style:
                  const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w800),
            ),
          ),
          const SizedBox(width: 4),
          GestureDetector(
            onTap: onRemove,
            child: const Icon(Icons.close_rounded, size: 15),
          ),
        ],
      ),
    );
  }
}

class CompareTable extends StatelessWidget {
  const CompareTable({required this.left, required this.right, super.key});

  final DemoCandidate left;
  final DemoCandidate right;

  @override
  Widget build(BuildContext context) {
    final rows = [
      CompareMetric(
        label: '材质',
        leftText: left.material,
        rightText: right.material,
        leftScore: left.materialScore,
        rightScore: right.materialScore,
      ),
      CompareMetric(
        label: '价格',
        leftText: '¥${left.amount.toStringAsFixed(0)}',
        rightText: '¥${right.amount.toStringAsFixed(0)}',
        leftScore: right.amount,
        rightScore: left.amount,
      ),
      CompareMetric(
        label: '库存',
        leftText: left.stockLabel,
        rightText: right.stockLabel,
        leftScore: left.stockScore,
        rightScore: right.stockScore,
      ),
      CompareMetric(
        label: '透气',
        leftText: '${left.breathabilityScore.round()}%',
        rightText: '${right.breathabilityScore.round()}%',
        leftScore: left.breathabilityScore,
        rightScore: right.breathabilityScore,
      ),
      CompareMetric(
        label: '日常',
        leftText: '${left.dailyScore.round()}%',
        rightText: '${right.dailyScore.round()}%',
        leftScore: left.dailyScore,
        rightScore: right.dailyScore,
      ),
    ];

    return Column(
      children: [
        Row(
          children: [
            const SizedBox(width: 52),
            Expanded(child: CompareHeader(candidate: left)),
            const SizedBox(width: 8),
            Expanded(child: CompareHeader(candidate: right)),
          ],
        ),
        const SizedBox(height: 8),
        for (final row in rows) CompareMetricRow(metric: row),
      ],
    );
  }
}

class CompareHeader extends StatelessWidget {
  const CompareHeader({required this.candidate, super.key});

  final DemoCandidate candidate;

  @override
  Widget build(BuildContext context) {
    return Text(
      candidate.platform,
      textAlign: TextAlign.center,
      style: TextStyle(
        color: candidate.accentColor,
        fontSize: 12,
        fontWeight: FontWeight.w900,
      ),
    );
  }
}

class CompareMetric {
  const CompareMetric({
    required this.label,
    required this.leftText,
    required this.rightText,
    required this.leftScore,
    required this.rightScore,
  });

  final String label;
  final String leftText;
  final String rightText;
  final double leftScore;
  final double rightScore;
}

class CompareMetricRow extends StatelessWidget {
  const CompareMetricRow({required this.metric, super.key});

  final CompareMetric metric;

  @override
  Widget build(BuildContext context) {
    final leftBetter = metric.leftScore > metric.rightScore;
    final rightBetter = metric.rightScore > metric.leftScore;
    final isNeutral = (metric.leftScore - metric.rightScore).abs() < 0.01;
    final total = metric.leftScore + metric.rightScore;
    final leftPercent = total <= 0 ? 50.0 : metric.leftScore / total * 100;
    final rightPercent = 100 - leftPercent;

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Row(
        children: [
          SizedBox(
            width: 52,
            child: Text(
              metric.label,
              style: const TextStyle(
                color: Color(0xFFD9F4EF),
                fontSize: 12,
                fontWeight: FontWeight.w900,
              ),
            ),
          ),
          Expanded(
            child: CompareValue(
              text: metric.leftText,
              percent: leftPercent,
              isBetter: leftBetter && !rightBetter,
              isNeutral: isNeutral,
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 7),
            child: Text(
              '---',
              style: TextStyle(
                color: Colors.white.withValues(alpha: 0.38),
                fontWeight: FontWeight.w900,
              ),
            ),
          ),
          Expanded(
            child: CompareValue(
              text: metric.rightText,
              percent: rightPercent,
              isBetter: rightBetter && !leftBetter,
              isNeutral: isNeutral,
            ),
          ),
        ],
      ),
    );
  }
}

class CompareValue extends StatelessWidget {
  const CompareValue({
    required this.text,
    required this.percent,
    required this.isBetter,
    required this.isNeutral,
    super.key,
  });

  final String text;
  final double percent;
  final bool isBetter;
  final bool isNeutral;

  @override
  Widget build(BuildContext context) {
    final color = isNeutral
        ? const Color(0xFFFFE7A8)
        : isBetter
            ? const Color(0xFF8BFFD9)
            : const Color(0xFFFFA9B5);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 7),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: color.withValues(alpha: 0.22)),
      ),
      child: Column(
        children: [
          Text(
            text,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: TextStyle(
              color: color,
              fontSize: 11.5,
              fontWeight: FontWeight.w900,
            ),
          ),
          const SizedBox(height: 3),
          Text(
            '${percent.round()}%',
            style: TextStyle(
              color: color.withValues(alpha: 0.92),
              fontSize: 10.5,
              fontWeight: FontWeight.w800,
            ),
          ),
        ],
      ),
    );
  }
}

class PlatformStreamedCandidateList extends StatelessWidget {
  const PlatformStreamedCandidateList({
    required this.candidates,
    required this.activePlatform,
    required this.isStreaming,
    required this.shimmer,
    required this.onOpen,
    required this.onPay,
    super.key,
  });

  final List<DemoCandidate> candidates;
  final String? activePlatform;
  final bool isStreaming;
  final double shimmer;
  final ValueChanged<DemoCandidate> onOpen;
  final ValueChanged<DemoCandidate> onPay;

  @override
  Widget build(BuildContext context) {
    final grouped = <String, List<DemoCandidate>>{};
    for (final candidate in candidates) {
      grouped.putIfAbsent(candidate.platform, () => []).add(candidate);
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (isStreaming && activePlatform != null) ...[
          PlatformSearchProgressBanner(platform: activePlatform!),
          const SizedBox(height: 10),
        ],
        for (final entry in grouped.entries) ...[
          PlatformResultSection(
            platform: entry.key,
            candidates: entry.value,
            active: isStreaming && entry.key == activePlatform,
            shimmer: shimmer,
            onOpen: onOpen,
            onPay: onPay,
          ),
          const SizedBox(height: 6),
        ],
      ],
    );
  }
}

class PlatformSearchProgressBanner extends StatelessWidget {
  const PlatformSearchProgressBanner({required this.platform, super.key});

  final String platform;

  @override
  Widget build(BuildContext context) {
    final accent = platformAccentColor(platform);
    return GlassPanel(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      child: Row(
        children: [
          Stack(
            alignment: Alignment.center,
            children: [
              SizedBox(
                width: 32,
                height: 32,
                child: CircularProgressIndicator(
                  strokeWidth: 2.4,
                  color: accent,
                  backgroundColor: Colors.white.withValues(alpha: 0.12),
                ),
              ),
              PlatformLogoBadge(platform: platform, size: 22),
            ],
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              '正在搜索 ${platformDisplayName(platform)}，结果会逐条出现',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                color: Color(0xFFFFF6D8),
                fontSize: 13,
                fontWeight: FontWeight.w900,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class PlatformResultSection extends StatelessWidget {
  const PlatformResultSection({
    required this.platform,
    required this.candidates,
    required this.active,
    required this.shimmer,
    required this.onOpen,
    required this.onPay,
    super.key,
  });

  final String platform;
  final List<DemoCandidate> candidates;
  final bool active;
  final double shimmer;
  final ValueChanged<DemoCandidate> onOpen;
  final ValueChanged<DemoCandidate> onPay;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(2, 4, 2, 8),
          child: Row(
            children: [
              PlatformLogoBadge(platform: platform, size: 24),
              const SizedBox(width: 8),
              Text(
                active
                    ? '正在搜索 ${platformDisplayName(platform)}'
                    : '${platformDisplayName(platform)} 结果',
                style: const TextStyle(
                  color: Color(0xFFFFF6D8),
                  fontSize: 13.5,
                  fontWeight: FontWeight.w900,
                ),
              ),
              const SizedBox(width: 8),
              _MiniTag(
                icon: Icons.inventory_2_rounded,
                label: '${candidates.length} 件',
              ),
            ],
          ),
        ),
        for (var index = 0; index < candidates.length; index += 1)
          AnimatedProductCard(
            candidate: candidates[index],
            index: index,
            shimmer: (shimmer + index * 0.11) % 1,
            onTap: () => onOpen(candidates[index]),
            onPay: () => onPay(candidates[index]),
          ),
      ],
    );
  }
}

class AnimatedProductCard extends StatelessWidget {
  const AnimatedProductCard({
    required this.candidate,
    required this.index,
    required this.shimmer,
    required this.onTap,
    required this.onPay,
    super.key,
  });

  final DemoCandidate candidate;
  final int index;
  final double shimmer;
  final VoidCallback onTap;
  final VoidCallback onPay;

  @override
  Widget build(BuildContext context) {
    return TweenAnimationBuilder<double>(
      tween: Tween(begin: 0, end: 1),
      duration: Duration(milliseconds: 520 + index * 80),
      curve: Curves.easeOutCubic,
      builder: (context, value, child) {
        return Opacity(
          opacity: value,
          child: Transform.translate(
            offset: Offset(0, (1 - value) * 24),
            child: Transform.scale(
              scale: 0.96 + value * 0.04,
              child: child,
            ),
          ),
        );
      },
      child: Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: Stack(
          children: [
            CandidateCard(
              candidate: candidate,
              onTap: onTap,
              onPay: onPay,
            ),
            Positioned.fill(
              child: IgnorePointer(
                child: CustomPaint(
                  painter: CardSparkPainter(
                    progress: (shimmer + index * 0.18) % 1,
                    color: candidate.accentColor,
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class CardSparkPainter extends CustomPainter {
  CardSparkPainter({required this.progress, required this.color});

  final double progress;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final start =
        Offset(size.width * (1.1 - progress * 1.25), size.height * 0.12);
    final end = start + const Offset(-70, 32);
    final paint = Paint()
      ..shader = LinearGradient(
        colors: [
          Colors.white.withValues(alpha: 0),
          color.withValues(alpha: 0.62),
          Colors.white.withValues(alpha: 0),
        ],
      ).createShader(Rect.fromPoints(start, end))
      ..strokeWidth = 2
      ..strokeCap = StrokeCap.round;
    canvas.drawLine(start, end, paint);

    final secondStart = Offset(
      size.width * (0.95 - progress * 1.10),
      size.height * 0.52,
    );
    final secondEnd = secondStart + const Offset(-48, 22);
    canvas.drawLine(
      secondStart,
      secondEnd,
      Paint()
        ..shader = LinearGradient(
          colors: [
            Colors.white.withValues(alpha: 0),
            Colors.white.withValues(alpha: 0.42),
            Colors.white.withValues(alpha: 0),
          ],
        ).createShader(Rect.fromPoints(secondStart, secondEnd))
        ..strokeWidth = 1.1
        ..strokeCap = StrokeCap.round,
    );

    _drawSpark(
      canvas,
      Offset(size.width * (0.18 + progress * 0.60), size.height * 0.24),
      3.0,
      0.72,
    );
    _drawSpark(
      canvas,
      Offset(size.width * (0.82 - progress * 0.44), size.height * 0.74),
      2.4,
      0.48,
    );
  }

  void _drawSpark(Canvas canvas, Offset center, double radius, double alpha) {
    final paint = Paint()
      ..color = Colors.white.withValues(alpha: alpha)
      ..strokeWidth = 1
      ..strokeCap = StrokeCap.round;
    canvas.drawLine(
      Offset(center.dx - radius, center.dy),
      Offset(center.dx + radius, center.dy),
      paint,
    );
    canvas.drawLine(
      Offset(center.dx, center.dy - radius),
      Offset(center.dx, center.dy + radius),
      paint,
    );
  }

  @override
  bool shouldRepaint(covariant CardSparkPainter oldDelegate) {
    return oldDelegate.progress != progress || oldDelegate.color != color;
  }
}

class ProductThumbnail extends StatelessWidget {
  const ProductThumbnail({
    required this.imageUrl,
    required this.accentColor,
    required this.iconSize,
    super.key,
  });

  final String? imageUrl;
  final Color accentColor;
  final double iconSize;

  @override
  Widget build(BuildContext context) {
    final url = imageUrl?.trim();
    if (url == null || url.isEmpty || url.startsWith('mock://')) {
      return _fallbackIcon();
    }
    if (url.startsWith('data:image')) {
      final commaIndex = url.indexOf(',');
      if (commaIndex > 0) {
        try {
          final bytes = base64Decode(url.substring(commaIndex + 1));
          return Image.memory(bytes, fit: BoxFit.cover);
        } catch (_) {
          return _fallbackIcon();
        }
      }
    }
    if (url.startsWith('http://') || url.startsWith('https://')) {
      return Image.network(
        url,
        fit: BoxFit.cover,
        errorBuilder: (_, __, ___) => _fallbackIcon(),
      );
    }
    return _fallbackIcon();
  }

  Widget _fallbackIcon() {
    return Icon(
      Icons.directions_run_rounded,
      color: accentColor,
      size: iconSize,
    );
  }
}

class PlatformLogoBadge extends StatelessWidget {
  const PlatformLogoBadge({
    required this.platform,
    this.size = 26,
    super.key,
  });

  final String platform;
  final double size;

  @override
  Widget build(BuildContext context) {
    final background = platformLogoBackground(platform);
    final accent = platformAccentColor(platform);
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: background,
        borderRadius: BorderRadius.circular(size * 0.28),
        border: Border.all(color: Colors.white.withValues(alpha: 0.72)),
        boxShadow: [
          BoxShadow(
            color: accent.withValues(alpha: 0.35),
            blurRadius: 10,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Text(
        platformLogoText(platform),
        style: TextStyle(
          color: Colors.white,
          fontSize: size * 0.48,
          fontWeight: FontWeight.w900,
          height: 1,
        ),
      ),
    );
  }
}

class CandidateCard extends StatelessWidget {
  const CandidateCard({
    required this.candidate,
    required this.onTap,
    required this.onPay,
    super.key,
  });

  final DemoCandidate candidate;
  final VoidCallback onTap;
  final VoidCallback onPay;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: GlassPanel(
        padding: const EdgeInsets.fromLTRB(11, 10, 10, 10),
        child: Row(
          children: [
            Container(
              width: 64,
              height: 74,
              clipBehavior: Clip.antiAlias,
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(17),
                gradient: LinearGradient(
                  begin: Alignment.topLeft,
                  end: Alignment.bottomRight,
                  colors: [
                    candidate.accentColor.withValues(alpha: 0.36),
                    Colors.white.withValues(alpha: 0.06),
                  ],
                ),
                border: Border.all(color: Colors.white.withValues(alpha: 0.12)),
              ),
              child: Stack(
                fit: StackFit.expand,
                children: [
                  ProductThumbnail(
                    imageUrl: candidate.imageUrl,
                    accentColor: candidate.accentColor,
                    iconSize: 32,
                  ),
                  Positioned(
                    left: 6,
                    top: 6,
                    child: PlatformLogoBadge(
                      platform: candidate.platform,
                      size: 23,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    candidate.shopName?.isNotEmpty == true
                        ? '${candidate.title} · ${candidate.shopName}'
                        : candidate.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 14.5,
                      height: 1.25,
                      fontWeight: FontWeight.w900,
                    ),
                  ),
                  const SizedBox(height: 5),
                  Row(
                    children: [
                      RatingStars(rating: candidate.rating),
                      const SizedBox(width: 5),
                      Text(
                        candidate.rating.toStringAsFixed(1),
                        style: const TextStyle(
                          color: Color(0xFFFFD77A),
                          fontSize: 11.5,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          candidate.reason,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            color: Colors.white.withValues(alpha: 0.68),
                            fontSize: 11.5,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 5),
                  Row(
                    children: [
                      Text(
                        '¥${candidate.amount.toStringAsFixed(0)}',
                        style: const TextStyle(
                          color: Color(0xFF95FFE0),
                          fontSize: 22,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                      const SizedBox(width: 8),
                      _StockChip(status: candidate.stockStatus),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Wrap(
                    spacing: 7,
                    runSpacing: 7,
                    children: [
                      _MiniTag(
                          icon: Icons.storefront_rounded,
                          label: platformDisplayName(candidate.platform)),
                      _MiniTag(
                          icon: Icons.verified_rounded,
                          label: '匹配 ${(candidate.matchScore * 100).round()}%'),
                      _MiniTag(
                          icon: Icons.local_shipping_rounded,
                          label: candidate.deliveryLabel),
                    ],
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: FilledButton.icon(
                          onPressed: onPay,
                          icon: const Icon(Icons.payment_rounded, size: 16),
                          label: const Text('去付款'),
                          style: FilledButton.styleFrom(
                            minimumSize: const Size(0, 34),
                            padding: const EdgeInsets.symmetric(horizontal: 10),
                            backgroundColor: const Color(0xFFFFE7A8),
                            foregroundColor: const Color(0xFF1C1428),
                            textStyle: const TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w900,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      OutlinedButton.icon(
                        onPressed: onTap,
                        icon: const Icon(Icons.info_outline_rounded, size: 16),
                        label: const Text('详情'),
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, 34),
                          padding: const EdgeInsets.symmetric(horizontal: 10),
                          foregroundColor: Colors.white.withValues(alpha: 0.86),
                          side: BorderSide(
                            color: Colors.white.withValues(alpha: 0.22),
                          ),
                          textStyle: const TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w900,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(width: 6),
            Icon(
              Icons.chevron_right_rounded,
              color: Colors.white.withValues(alpha: 0.48),
              size: 24,
            ),
          ],
        ),
      ),
    );
  }
}

class RatingStars extends StatelessWidget {
  const RatingStars({required this.rating, super.key});

  final double rating;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (var index = 0; index < 5; index += 1)
          Icon(
            rating >= index + 0.75
                ? Icons.star_rounded
                : rating >= index + 0.25
                    ? Icons.star_half_rounded
                    : Icons.star_border_rounded,
            color: const Color(0xFFFFD77A),
            size: 13,
          ),
      ],
    );
  }
}

class EmptyResultsCard extends StatelessWidget {
  const EmptyResultsCard({this.onLoosen, super.key});

  final VoidCallback? onLoosen;

  @override
  Widget build(BuildContext context) {
    return GlassPanel(
      padding: const EdgeInsets.all(18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text(
            '当前条件下没有候选，可以放宽价格或先保留未知货源。',
            style: TextStyle(color: Color(0xFFD9F4EF), height: 1.45),
          ),
          if (onLoosen != null) ...[
            const SizedBox(height: 12),
            TextButton.icon(
              onPressed: onLoosen,
              icon: const Icon(Icons.tune_rounded),
              label: const Text('放宽条件'),
            ),
          ],
        ],
      ),
    );
  }
}

class CandidateDetailSheet extends StatelessWidget {
  const CandidateDetailSheet({
    required this.candidate,
    required this.sessionId,
    required this.isCompared,
    required this.onCompareToggle,
    required this.onPay,
    super.key,
  });

  final DemoCandidate candidate;
  final String sessionId;
  final bool isCompared;
  final VoidCallback onCompareToggle;
  final VoidCallback onPay;

  @override
  Widget build(BuildContext context) {
    final bottomPadding = MediaQuery.of(context).padding.bottom;
    return ClipRRect(
      borderRadius: const BorderRadius.vertical(top: Radius.circular(30)),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
        child: Container(
          padding: EdgeInsets.fromLTRB(18, 12, 18, 18 + bottomPadding),
          decoration: BoxDecoration(
            color: const Color(0xFF081A2D).withValues(alpha: 0.94),
            border: Border(
              top: BorderSide(color: Colors.white.withValues(alpha: 0.16)),
            ),
          ),
          child: SafeArea(
            top: false,
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Center(
                    child: Container(
                      width: 42,
                      height: 4,
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.32),
                        borderRadius: BorderRadius.circular(999),
                      ),
                    ),
                  ),
                  const SizedBox(height: 18),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Container(
                        width: 86,
                        height: 106,
                        clipBehavior: Clip.antiAlias,
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(22),
                          gradient: LinearGradient(
                            begin: Alignment.topLeft,
                            end: Alignment.bottomRight,
                            colors: [
                              candidate.accentColor.withValues(alpha: 0.42),
                              Colors.white.withValues(alpha: 0.07),
                            ],
                          ),
                          border: Border.all(
                            color: Colors.white.withValues(alpha: 0.14),
                          ),
                        ),
                        child: ProductThumbnail(
                          imageUrl: candidate.imageUrl,
                          accentColor: candidate.accentColor,
                          iconSize: 42,
                        ),
                      ),
                      const SizedBox(width: 14),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              candidate.title,
                              style: const TextStyle(
                                fontSize: 19,
                                height: 1.22,
                                fontWeight: FontWeight.w900,
                              ),
                            ),
                            const SizedBox(height: 10),
                            Wrap(
                              spacing: 8,
                              runSpacing: 8,
                              children: [
                                _StockChip(status: candidate.stockStatus),
                                _SoftChip(
                                  icon: Icons.storefront_rounded,
                                  label:
                                      platformDisplayName(candidate.platform),
                                  color: const Color(0xFF93B8FF),
                                ),
                                _SoftChip(
                                  icon: Icons.verified_rounded,
                                  label:
                                      '匹配 ${(candidate.matchScore * 100).round()}%',
                                  color: const Color(0xFF8BFFD9),
                                ),
                                _SoftChip(
                                  icon: Icons.star_rounded,
                                  label: candidate.rating.toStringAsFixed(1),
                                  color: const Color(0xFFFFD77A),
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 20),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      Text(
                        '¥${candidate.amount.toStringAsFixed(0)}',
                        style: const TextStyle(
                          color: Color(0xFF95FFE0),
                          fontSize: 34,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          '${candidate.reason} · ${candidate.candidateItemId} · $sessionId',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            color: Color(0xFFB9D9D3),
                            fontSize: 12,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 18),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      for (final tag in candidate.decisionTags)
                        _MiniTag(icon: Icons.auto_awesome_rounded, label: tag),
                    ],
                  ),
                  const SizedBox(height: 18),
                  const Text(
                    '匹配依据',
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900),
                  ),
                  const SizedBox(height: 10),
                  for (final bullet in candidate.detailBullets)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 10),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Icon(
                            Icons.check_circle_rounded,
                            color: candidate.accentColor,
                            size: 18,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              bullet,
                              style: const TextStyle(
                                color: Color(0xFFE3F9F4),
                                height: 1.38,
                                fontSize: 13.5,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      Expanded(
                        child: FilledButton.icon(
                          onPressed: () {
                            onCompareToggle();
                            ScaffoldMessenger.of(context)
                              ..hideCurrentSnackBar()
                              ..showSnackBar(
                                SnackBar(
                                  content: Text(
                                    isCompared
                                        ? '已移出对比池。'
                                        : '已加入对比池，再选一个商品即可对比。',
                                  ),
                                  behavior: SnackBarBehavior.floating,
                                ),
                              );
                            Navigator.of(context).pop();
                          },
                          icon: Icon(
                            isCompared
                                ? Icons.remove_circle_outline_rounded
                                : Icons.compare_arrows_rounded,
                          ),
                          label: Text(isCompared ? '移出对比' : '加入对比'),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: () {
                            final url = candidate.productUrl;
                            if (url != null && url.isNotEmpty) {
                              unawaited(
                                  Clipboard.setData(ClipboardData(text: url)));
                            }
                            ScaffoldMessenger.of(context)
                              ..hideCurrentSnackBar()
                              ..showSnackBar(
                                SnackBar(
                                  content: Text(
                                    candidate.productUrl?.isNotEmpty == true
                                        ? '已复制商城链接，后续可接外跳打开。'
                                        : '后端暂未返回商品来源链接。',
                                  ),
                                  behavior: SnackBarBehavior.floating,
                                ),
                              );
                          },
                          icon: const Icon(Icons.open_in_new_rounded),
                          label: const Text('查看来源'),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  FilledButton.icon(
                    onPressed: onPay,
                    icon: const Icon(Icons.payment_rounded),
                    label: const Text('选择支付方式'),
                    style: FilledButton.styleFrom(
                      minimumSize: const Size.fromHeight(48),
                      backgroundColor: const Color(0xFFFFE7A8),
                      foregroundColor: const Color(0xFF1C1428),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class PaymentActionSheet extends StatefulWidget {
  const PaymentActionSheet({required this.candidate, super.key});

  final DemoCandidate candidate;

  @override
  State<PaymentActionSheet> createState() => _PaymentActionSheetState();
}

class _PaymentActionSheetState extends State<PaymentActionSheet> {
  String _method = 'wechat_pay';

  @override
  Widget build(BuildContext context) {
    final bottomPadding = MediaQuery.of(context).padding.bottom;
    final candidate = widget.candidate;
    const methods = [
      PaymentMethodOption(
        code: 'wechat_pay',
        label: '微信支付',
        shortLabel: '微',
        color: Color(0xFF21C05E),
        icon: Icons.chat_bubble_rounded,
      ),
      PaymentMethodOption(
        code: 'alipay',
        label: '支付宝',
        shortLabel: '支',
        color: Color(0xFF1677FF),
        icon: Icons.account_balance_wallet_rounded,
      ),
      PaymentMethodOption(
        code: 'unionpay',
        label: '银联支付',
        shortLabel: '联',
        color: Color(0xFF005BAC),
        icon: Icons.credit_card_rounded,
      ),
    ];

    return ClipRRect(
      borderRadius: const BorderRadius.vertical(top: Radius.circular(30)),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
        child: Container(
          padding: EdgeInsets.fromLTRB(18, 12, 18, 18 + bottomPadding),
          decoration: BoxDecoration(
            color: const Color(0xFF081A2D).withValues(alpha: 0.96),
            border: Border(
              top: BorderSide(color: Colors.white.withValues(alpha: 0.16)),
            ),
          ),
          child: SafeArea(
            top: false,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Center(
                  child: Container(
                    width: 42,
                    height: 4,
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(alpha: 0.32),
                      borderRadius: BorderRadius.circular(999),
                    ),
                  ),
                ),
                const SizedBox(height: 18),
                const Text(
                  '确认支付',
                  style: TextStyle(fontSize: 20, fontWeight: FontWeight.w900),
                ),
                const SizedBox(height: 12),
                GlassPanel(
                  padding: const EdgeInsets.all(12),
                  child: Row(
                    children: [
                      PlatformLogoBadge(platform: candidate.platform, size: 34),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              candidate.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 15,
                                fontWeight: FontWeight.w900,
                              ),
                            ),
                            const SizedBox(height: 5),
                            Text(
                              '${platformDisplayName(candidate.platform)} · ${candidate.shopName?.isNotEmpty == true ? candidate.shopName : '店铺待确认'}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                color: Colors.white.withValues(alpha: 0.68),
                                fontSize: 12,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 12),
                      Text(
                        '¥${candidate.amount.toStringAsFixed(0)}',
                        style: const TextStyle(
                          color: Color(0xFF95FFE0),
                          fontSize: 24,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),
                Row(
                  children: [
                    for (var index = 0; index < methods.length; index += 1) ...[
                      Expanded(
                        child: PaymentMethodTile(
                          option: methods[index],
                          selected: _method == methods[index].code,
                          onTap: () => setState(
                            () => _method = methods[index].code,
                          ),
                        ),
                      ),
                      if (index != methods.length - 1) const SizedBox(width: 8),
                    ],
                  ],
                ),
                if (candidate.productUrl?.isNotEmpty == true) ...[
                  const SizedBox(height: 14),
                  GlassPanel(
                    padding: const EdgeInsets.all(11),
                    child: Row(
                      children: [
                        const Icon(Icons.link_rounded, size: 18),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            candidate.productUrl!,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: Colors.white.withValues(alpha: 0.72),
                              fontSize: 11.5,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                const SizedBox(height: 16),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: () {
                          final url = candidate.productUrl;
                          if (url != null && url.isNotEmpty) {
                            unawaited(
                              Clipboard.setData(ClipboardData(text: url)),
                            );
                          }
                          ScaffoldMessenger.of(context)
                            ..hideCurrentSnackBar()
                            ..showSnackBar(
                              SnackBar(
                                content: Text(
                                  url != null && url.isNotEmpty
                                      ? '已复制商城链接。'
                                      : '后端暂未返回商城链接。',
                                ),
                                behavior: SnackBarBehavior.floating,
                              ),
                            );
                        },
                        icon: const Icon(Icons.copy_rounded),
                        label: const Text('复制链接'),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: FilledButton.icon(
                        onPressed: () {
                          Navigator.of(context).pop();
                          ScaffoldMessenger.of(context)
                            ..hideCurrentSnackBar()
                            ..showSnackBar(
                              SnackBar(
                                content: Text(
                                  '已选择 ${_selectedPaymentLabel(methods)}，支付接口后续接入真实平台。',
                                ),
                                behavior: SnackBarBehavior.floating,
                              ),
                            );
                        },
                        icon: const Icon(Icons.lock_rounded),
                        label: const Text('模拟支付'),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  String _selectedPaymentLabel(List<PaymentMethodOption> methods) {
    return methods
        .firstWhere(
          (method) => method.code == _method,
          orElse: () => methods.first,
        )
        .label;
  }
}

class PaymentMethodOption {
  const PaymentMethodOption({
    required this.code,
    required this.label,
    required this.shortLabel,
    required this.color,
    required this.icon,
  });

  final String code;
  final String label;
  final String shortLabel;
  final Color color;
  final IconData icon;
}

class PaymentMethodTile extends StatelessWidget {
  const PaymentMethodTile({
    required this.option,
    required this.selected,
    required this.onTap,
    super.key,
  });

  final PaymentMethodOption option;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(18),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 10),
        decoration: BoxDecoration(
          color: selected
              ? option.color.withValues(alpha: 0.18)
              : Colors.white.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(18),
          border: Border.all(
            color: selected
                ? option.color.withValues(alpha: 0.70)
                : Colors.white.withValues(alpha: 0.12),
          ),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 30,
              height: 30,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: option.color,
                borderRadius: BorderRadius.circular(10),
              ),
              child: Text(
                option.shortLabel,
                style: const TextStyle(
                  color: Colors.white,
                  fontSize: 15,
                  fontWeight: FontWeight.w900,
                ),
              ),
            ),
            const SizedBox(height: 6),
            Text(
              option.label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: selected
                    ? Colors.white
                    : Colors.white.withValues(alpha: 0.78),
                fontSize: 11,
                fontWeight: FontWeight.w900,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class AssistantBubble extends StatelessWidget {
  const AssistantBubble({
    required this.message,
    this.onAssistantTap,
    super.key,
  });

  final String message;
  final VoidCallback? onAssistantTap;

  @override
  Widget build(BuildContext context) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 252),
          child: AnimatedSwitcher(
            duration: const Duration(milliseconds: 320),
            child: GlassPanel(
              key: ValueKey(message),
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Text(
                message,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  color: Color(0xFFE7FFF9),
                  fontSize: 12.5,
                  height: 1.18,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
          ),
        ),
        const SizedBox(width: 8),
        Tooltip(
          message: '使用答疑',
          child: GestureDetector(
            onTap: onAssistantTap,
            child: const RobotLogo(size: 50),
          ),
        ),
      ],
    );
  }
}

class HomeAssistantIcon extends StatelessWidget {
  const HomeAssistantIcon({required this.size, super.key});

  final double size;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        gradient: const LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [
            Color(0xFF12C8FF),
            Color(0xFF006BFF),
            Color(0xFF5048FF),
          ],
        ),
        boxShadow: [
          BoxShadow(
            color: const Color(0xFF006BFF).withValues(alpha: 0.52),
            blurRadius: 22,
            offset: const Offset(0, 10),
          ),
        ],
      ),
      child: CustomPaint(painter: HomeAssistantIconPainter()),
    );
  }
}

class HomeAssistantIconPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = Colors.white.withValues(alpha: 0.92)
      ..style = PaintingStyle.stroke
      ..strokeWidth = size.width * 0.065
      ..strokeCap = StrokeCap.round;
    final center = Offset(size.width / 2, size.height / 2);
    final radius = size.width * 0.16;

    for (var i = 0; i < 4; i += 1) {
      final angle = pi / 4 + i * pi / 2;
      final dot = center + Offset(cos(angle), sin(angle)) * radius;
      canvas.drawCircle(dot, size.width * 0.055, Paint()..color = Colors.white);
      canvas.drawLine(center, dot, paint);
    }
    canvas.drawCircle(
      center,
      size.width * 0.065,
      Paint()..color = Colors.white.withValues(alpha: 0.98),
    );
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}

class AssistantHelpSheet extends StatefulWidget {
  const AssistantHelpSheet({super.key});

  @override
  State<AssistantHelpSheet> createState() => _AssistantHelpSheetState();
}

class _AssistantHelpSheetState extends State<AssistantHelpSheet> {
  final _questionController = TextEditingController();
  String? _answer;
  bool _isSubmitting = false;

  @override
  void dispose() {
    _questionController.dispose();
    super.dispose();
  }

  Future<void> _submitQuestion() async {
    final question = _questionController.text.trim();
    if (question.isEmpty || _isSubmitting) return;
    setState(() => _isSubmitting = true);
    final answer = await requirementSubmitter.submitAssistantQuestion(question);
    if (!mounted) return;
    setState(() {
      _answer = answer;
      _isSubmitting = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    final bottomPadding = MediaQuery.of(context).padding.bottom;
    return ClipRRect(
      borderRadius: const BorderRadius.vertical(top: Radius.circular(30)),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
        child: Container(
          padding: EdgeInsets.fromLTRB(18, 14, 18, 18 + bottomPadding),
          decoration: BoxDecoration(
            color: const Color(0xFF081A2D).withValues(alpha: 0.96),
            border: Border(
              top: BorderSide(color: Colors.white.withValues(alpha: 0.16)),
            ),
          ),
          child: SafeArea(
            top: false,
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Center(
                    child: Container(
                      width: 42,
                      height: 4,
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.32),
                        borderRadius: BorderRadius.circular(999),
                      ),
                    ),
                  ),
                  const SizedBox(height: 18),
                  const Row(
                    children: [
                      RobotLogo(size: 42),
                      SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          'App 使用答疑',
                          style: TextStyle(
                            fontSize: 20,
                            fontWeight: FontWeight.w900,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 14),
                  const Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      _MiniTag(
                          icon: Icons.photo_camera_rounded, label: '拍照找同款'),
                      _MiniTag(icon: Icons.mic_rounded, label: '语音直接搜索'),
                      _MiniTag(icon: Icons.tune_rounded, label: '继续收敛条件'),
                      _MiniTag(icon: Icons.touch_app_rounded, label: '点商品看详情'),
                    ],
                  ),
                  const SizedBox(height: 16),
                  const HelpQuestionCard(
                    question: '我不拍照也能搜吗？',
                    answer:
                        '可以。点击“语音助手搜索”，直接说出商品型号、颜色、预算和货源要求，当前前端会先用 demo 候选展示，后续接大模型和后端搜索。',
                  ),
                  const HelpQuestionCard(
                    question: '搜出来以后怎么继续筛？',
                    answer: '可以点快捷标签，也可以在继续收敛框输入“500以内”“只看有货”“先看最低价”等要求。',
                  ),
                  const HelpQuestionCard(
                    question: '评分和匹配度是什么意思？',
                    answer:
                        '匹配度偏向“是不是像同款”，评分偏向“是否值得优先看”，后续会由价格、库存、店铺和模型判断综合生成。',
                  ),
                  const SizedBox(height: 14),
                  TextField(
                    controller: _questionController,
                    minLines: 1,
                    maxLines: 3,
                    decoration: InputDecoration(
                      hintText: '问问我怎么使用这个 App',
                      filled: true,
                      fillColor: Colors.white.withValues(alpha: 0.10),
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(18),
                        borderSide: BorderSide.none,
                      ),
                    ),
                  ),
                  const SizedBox(height: 10),
                  FilledButton.icon(
                    onPressed: _isSubmitting ? null : _submitQuestion,
                    icon: _isSubmitting
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.send_rounded),
                    label: const Text('咨询助手'),
                  ),
                  if (_answer != null) ...[
                    const SizedBox(height: 12),
                    GlassPanel(
                      padding: const EdgeInsets.all(14),
                      child: Text(
                        _answer!,
                        style: const TextStyle(
                          color: Color(0xFFE7FFF9),
                          height: 1.45,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class HelpQuestionCard extends StatelessWidget {
  const HelpQuestionCard({
    required this.question,
    required this.answer,
    super.key,
  });

  final String question;
  final String answer;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: GlassPanel(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              question,
              style:
                  const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w900),
            ),
            const SizedBox(height: 6),
            Text(
              answer,
              style: const TextStyle(
                color: Color(0xFFD6F3ED),
                fontSize: 12.5,
                height: 1.4,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class GlassPanel extends StatelessWidget {
  const GlassPanel({
    required this.child,
    this.padding = EdgeInsets.zero,
    super.key,
  });

  final Widget child;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: BorderRadius.circular(24),
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
        child: Container(
          padding: padding,
          decoration: BoxDecoration(
            color: const Color(0xFF0D1F36).withValues(alpha: 0.44),
            borderRadius: BorderRadius.circular(24),
            border: Border.all(color: Colors.white.withValues(alpha: 0.14)),
            boxShadow: [
              BoxShadow(
                color: const Color(0xFF050711).withValues(alpha: 0.28),
                blurRadius: 30,
                offset: const Offset(0, 18),
              ),
            ],
          ),
          child: child,
        ),
      ),
    );
  }
}

class GlassIconButton extends StatelessWidget {
  const GlassIconButton({
    required this.icon,
    required this.onPressed,
    this.strong = false,
    super.key,
  });

  final IconData icon;
  final VoidCallback onPressed;
  final bool strong;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: strong
          ? const Color(0xFF89FFE3)
          : Colors.white.withValues(alpha: 0.10),
      shape: const CircleBorder(),
      child: InkWell(
        customBorder: const CircleBorder(),
        onTap: onPressed,
        child: SizedBox(
          width: 44,
          height: 44,
          child: Icon(
            icon,
            color: strong ? const Color(0xFF031614) : const Color(0xFFE9FFF9),
          ),
        ),
      ),
    );
  }
}

class _SoftChip extends StatelessWidget {
  const _SoftChip({
    required this.icon,
    required this.label,
    required this.color,
  });

  final IconData icon;
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: color.withValues(alpha: 0.28)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, color: color, size: 15),
          const SizedBox(width: 5),
          Text(
            label,
            style: TextStyle(
              color: color,
              fontSize: 12,
              fontWeight: FontWeight.w800,
            ),
          ),
        ],
      ),
    );
  }
}

class _MiniTag extends StatelessWidget {
  const _MiniTag({required this.icon, required this.label});

  final IconData icon;
  final String label;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
      decoration: BoxDecoration(
        color: Colors.white.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 13, color: const Color(0xFFC7ECE5)),
          const SizedBox(width: 4),
          Text(
            label,
            style: const TextStyle(
              color: Color(0xFFC7ECE5),
              fontSize: 11.5,
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ),
    );
  }
}

class _StockChip extends StatelessWidget {
  const _StockChip({required this.status});

  final StockStatus status;

  @override
  Widget build(BuildContext context) {
    final color = switch (status) {
      StockStatus.inStock => const Color(0xFF8BFFD9),
      StockStatus.unknown => const Color(0xFFFFE2A6),
      StockStatus.outOfStock => const Color(0xFFFFA9B5),
    };
    final text = switch (status) {
      StockStatus.inStock => '有货',
      StockStatus.unknown => '未知',
      StockStatus.outOfStock => '无货',
    };
    return _SoftChip(icon: Icons.inventory_rounded, label: text, color: color);
  }
}

enum StockStatus { inStock, unknown, outOfStock }

class StyleRecommendation {
  const StyleRecommendation({
    required this.title,
    required this.copy,
    required this.action,
    required this.prompt,
    required this.icon,
    required this.colors,
  });

  final String title;
  final String copy;
  final String action;
  final String prompt;
  final IconData icon;
  final List<Color> colors;
}

const styleRecommendations = [
  StyleRecommendation(
    title: '赛木里湖打卡感',
    copy: '当前鞋款偏轻运动风，和湖边蓝白外套、浅色长裤的旅行穿搭很契合。',
    action: '筛出轻便有货款',
    prompt: '只看有货，轻便一点',
    icon: Icons.landscape_rounded,
    colors: [Color(0xFF6D7FB6), Color(0xFFE8C08A), Color(0xFFFFD77A)],
  ),
  StyleRecommendation(
    title: '周末城市通勤',
    copy: '黑白鞋更适合灰色卫衣、直筒裤和托特包，低调但不沉闷。',
    action: '500以内优先',
    prompt: '500以内，先看最低价',
    icon: Icons.location_city_rounded,
    colors: [Color(0xFF463046), Color(0xFFB47561), Color(0xFFFFB84A)],
  ),
  StyleRecommendation(
    title: '爆款同色系',
    copy: '这类黑白跑鞋近期更容易搭户外机能外套，可以保留同系列替代款。',
    action: '加入替代款',
    prompt: '可以看同系列替代款',
    icon: Icons.local_fire_department_rounded,
    colors: [Color(0xFF3F2B50), Color(0xFFE68458), Color(0xFFFFD36C)],
  ),
];

const popularShoeBrands = [
  'Nike',
  'adidas',
  'Air Jordan',
  'New Balance',
  'ASICS',
  'PUMA',
  'HOKA',
  'On',
  'Salomon',
  'Converse',
  'Vans',
  '李宁',
  '安踏',
  '特步',
  '361°',
];

class MvpFilterSpec {
  const MvpFilterSpec({
    this.priceMin,
    this.priceMax,
    this.stockOnly = false,
    this.platform,
    this.brand,
    this.shopType,
    this.cheapestFirst = false,
  });

  final double? priceMin;
  final double? priceMax;
  final bool stockOnly;
  final String? platform;
  final String? brand;
  final String? shopType;
  final bool cheapestFirst;

  MvpFilterSpec mergePrompt(String prompt) {
    final normalized = prompt.trim();
    final nextPrice = _extractPriceMax(normalized);
    final nextPlatform = _extractPlatform(normalized);
    final nextBrand = _extractBrand(normalized);
    final clearsStock = normalized.contains('保留未知') ||
        normalized.contains('不限货源') ||
        normalized.contains('不限库存');
    final wantsStock = normalized.contains('有货') || normalized.contains('现货');
    final wantsCheapest = normalized.contains('最低') ||
        normalized.contains('低价') ||
        normalized.contains('便宜') ||
        normalized.contains('价格优先');

    return MvpFilterSpec(
      priceMin: priceMin,
      priceMax: nextPrice ?? priceMax,
      stockOnly: clearsStock ? false : (wantsStock || stockOnly),
      platform: nextPlatform ?? platform,
      brand: nextBrand ?? brand,
      shopType: shopType,
      cheapestFirst: wantsCheapest || cheapestFirst,
    );
  }

  MvpFilterSpec withPlatform(String? nextPlatform) {
    return MvpFilterSpec(
      priceMin: priceMin,
      priceMax: priceMax,
      stockOnly: stockOnly,
      platform: nextPlatform,
      brand: brand,
      shopType: shopType,
      cheapestFirst: cheapestFirst,
    );
  }

  bool matches(DemoCandidate candidate) {
    if (priceMin != null && candidate.amount < priceMin!) return false;
    if (priceMax != null && candidate.amount > priceMax!) return false;
    if (stockOnly && candidate.stockStatus != StockStatus.inStock) return false;
    if (platform != null &&
        platformDisplayName(candidate.platform) !=
            platformDisplayName(platform!)) {
      return false;
    }
    if (brand != null && !_candidateContains(candidate, brand!)) return false;
    if (shopType != null && !_candidateContains(candidate, shopType!)) {
      return false;
    }
    return true;
  }

  List<String> get labels {
    final chips = <String>[];
    chips.add('鞋类同款');
    if (priceMin != null) chips.add('¥${priceMin!.round()}以上');
    if (priceMax != null) chips.add('¥${priceMax!.round()}以内');
    if (stockOnly) chips.add('只看有货');
    if (platform != null) chips.add(platformDisplayName(platform!));
    if (brand != null) chips.add(brand!);
    if (shopType != null) chips.add(shopType!);
    if (cheapestFirst) chips.add('低价优先');
    return chips;
  }

  int get activeCount {
    var count = 0;
    if (priceMin != null || priceMax != null) count += 1;
    if (stockOnly) count += 1;
    if (platform != null) count += 1;
    if (brand != null) count += 1;
    if (shopType != null) count += 1;
    return count;
  }

  static double? _extractPriceMax(String prompt) {
    final match = RegExp(r'(\d{2,5})\s*(?:元|块|以内|以下|内)?').firstMatch(prompt);
    if (match == null) return null;
    return double.tryParse(match.group(1)!);
  }

  static String? _extractPlatform(String prompt) {
    if (prompt.contains('淘宝')) return 'taobao';
    if (prompt.contains('天猫')) return 'tmall';
    if (prompt.contains('得物')) return 'dewu';
    if (prompt.contains('京东')) return 'jd';
    if (prompt.contains('拼多多')) return 'pdd';
    if (prompt.contains('抖音')) return 'douyin';
    final platformMatch = RegExp(r'平台\s*([A-Ca-c])').firstMatch(prompt);
    if (platformMatch == null) return null;
    return '平台 ${platformMatch.group(1)!.toUpperCase()}';
  }

  static String? _extractBrand(String prompt) {
    final normalized = prompt.toLowerCase();
    for (final brand in popularShoeBrands) {
      if (normalized.contains(brand.toLowerCase())) return brand;
    }
    return null;
  }

  static bool _candidateContains(DemoCandidate candidate, String needle) {
    final normalizedNeedle = needle.toLowerCase();
    final haystack = [
      candidate.title,
      candidate.brand ?? '',
      candidate.shopName ?? '',
      candidate.shopType ?? '',
      candidate.material,
      ...candidate.decisionTags,
    ].join(' ').toLowerCase();
    return haystack.contains(normalizedNeedle);
  }
}

class DemoCandidate {
  const DemoCandidate({
    required this.candidateItemId,
    required this.title,
    required this.platform,
    required this.amount,
    this.brand,
    this.shopName,
    this.shopType,
    this.imageUrl,
    this.productUrl,
    required this.stockStatus,
    required this.reason,
    required this.matchScore,
    required this.rating,
    required this.material,
    required this.materialScore,
    required this.breathabilityScore,
    required this.dailyScore,
    this.deliveryDaysOverride,
    required this.decisionTags,
    required this.detailBullets,
    required this.accentColor,
  });

  final String candidateItemId;
  final String title;
  final String platform;
  final double amount;
  final String? brand;
  final String? shopName;
  final String? shopType;
  final String? imageUrl;
  final String? productUrl;
  final StockStatus stockStatus;
  final String reason;
  final double matchScore;
  final double rating;
  final String material;
  final double materialScore;
  final double breathabilityScore;
  final double dailyScore;
  final int? deliveryDaysOverride;
  final List<String> decisionTags;
  final List<String> detailBullets;
  final Color accentColor;

  String get stockLabel {
    return switch (stockStatus) {
      StockStatus.inStock => '有货',
      StockStatus.unknown => '未知',
      StockStatus.outOfStock => '无货',
    };
  }

  double get stockScore {
    return switch (stockStatus) {
      StockStatus.inStock => 92,
      StockStatus.unknown => 54,
      StockStatus.outOfStock => 18,
    };
  }

  int get deliveryDays {
    if (deliveryDaysOverride != null) return deliveryDaysOverride!;
    final normalized = platformDisplayName(platform);
    if (normalized == '京东') return 1;
    if (normalized == '得物' || normalized == '天猫') return 2;
    if (normalized == '淘宝' || normalized == '拼多多') return 3;
    return 2 + candidateItemId.hashCode.abs() % 3;
  }

  String get deliveryLabel {
    final days = deliveryDays;
    if (days <= 1) return '最快明日达';
    return '预计 $days 天';
  }
}

const demoCandidates = [
  DemoCandidate(
    candidateItemId: 'cand-local-001',
    title: 'Nike Air Zoom Pegasus 40 Black White',
    platform: '平台 A',
    amount: 469,
    stockStatus: StockStatus.inStock,
    reason: '当前低价',
    matchScore: 0.96,
    rating: 4.8,
    material: '工程网布',
    materialScore: 82,
    breathabilityScore: 86,
    dailyScore: 78,
    decisionTags: ['价格最低', '有货', '颜色接近'],
    detailBullets: [
      '识别为黑白配色跑鞋，鞋身结构与候选图高度接近。',
      '当前候选价格低于同池均值，适合优先查看。',
      '库存状态为有货，可作为首轮推荐项。',
    ],
    accentColor: Color(0xFF8BFFD9),
  ),
  DemoCandidate(
    candidateItemId: 'cand-local-002',
    title: 'Nike Air Zoom Pegasus 40 Black',
    platform: '平台 B',
    amount: 499,
    stockStatus: StockStatus.unknown,
    reason: '价格接近',
    matchScore: 0.91,
    rating: 4.5,
    material: '针织网面',
    materialScore: 76,
    breathabilityScore: 80,
    dailyScore: 74,
    decisionTags: ['预算内', '货源待确认', '同款相似'],
    detailBullets: [
      '鞋型轮廓和黑色鞋面匹配，白色细节相对较少。',
      '价格仍在 500 元附近，适合在预算内保留。',
      '货源状态暂未确认，后端接入后需要二次校验。',
    ],
    accentColor: Color(0xFF9DBBFF),
  ),
  DemoCandidate(
    candidateItemId: 'cand-local-003',
    title: 'Nike Air Zoom Pegasus 40 Black White',
    platform: '平台 C',
    amount: 529,
    stockStatus: StockStatus.outOfStock,
    reason: '同款匹配',
    matchScore: 0.94,
    rating: 4.2,
    material: '轻质网布',
    materialScore: 79,
    breathabilityScore: 84,
    dailyScore: 70,
    decisionTags: ['同款高匹配', '超出预算', '暂时无货'],
    detailBullets: [
      '标题、配色和鞋型信息都较完整，匹配可信度较高。',
      '价格高于 500 元预算，适合放宽预算后再比较。',
      '当前为无货状态，不作为优先购买候选。',
    ],
    accentColor: Color(0xFFFFC2CA),
  ),
  DemoCandidate(
    candidateItemId: 'cand-local-004',
    title: 'Nike Pegasus 40 Shield Dark Navy',
    platform: '平台 A',
    amount: 589,
    stockStatus: StockStatus.inStock,
    reason: '可替代款',
    matchScore: 0.84,
    rating: 4.1,
    material: '防泼水织物',
    materialScore: 88,
    breathabilityScore: 62,
    dailyScore: 72,
    decisionTags: ['同系列', '有货', '价格偏高'],
    detailBullets: [
      '同系列鞋款，深色外观接近，但细节和版本不完全一致。',
      '适合用户接受替代款时保留，不进入严格同款第一梯队。',
      '价格高于首轮预算，低价优先时会排在后面。',
    ],
    accentColor: Color(0xFFFFD37B),
  ),
  DemoCandidate(
    candidateItemId: 'cand-local-005',
    title: 'Nike Air Zoom Pegasus 40 Women Black White',
    platform: '平台 B',
    amount: 459,
    stockStatus: StockStatus.inStock,
    reason: '尺码需确认',
    matchScore: 0.88,
    rating: 4.6,
    material: '透气网布',
    materialScore: 80,
    breathabilityScore: 88,
    dailyScore: 76,
    decisionTags: ['低价', '有货', '尺码风险'],
    detailBullets: [
      '同款关键词和配色一致，但版本可能偏女款。',
      '价格在候选池中有优势，适合保留进行尺码确认。',
      '后续商品详情页需要展示尺码、店铺和跳转来源。',
    ],
    accentColor: Color(0xFFFFA4D3),
  ),
];
