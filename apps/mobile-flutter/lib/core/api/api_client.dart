import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';

class ShoppingApiClient {
  ShoppingApiClient({
    required this.baseUrl,
    http.Client? httpClient,
    this.timeout = const Duration(seconds: 60),
    this.enableAutoAuth = true,
  }) : _httpClient = httpClient ?? http.Client();

  final String baseUrl;
  final Duration timeout;
  final bool enableAutoAuth;
  final http.Client _httpClient;
  String? _accessToken;
  Future<String?>? _pendingAuth;

  static const _deviceEmail = 'legacy@example.invalid';
  static const _devicePassword = 'REDACTED_TEST_ONLY';

  Uri endpoint(String path) {
    final normalizedBase = baseUrl.endsWith('/')
        ? baseUrl.substring(0, baseUrl.length - 1)
        : baseUrl;
    final normalizedPath = path.startsWith('/') ? path : '/$path';
    return Uri.parse('$normalizedBase$normalizedPath');
  }

  Future<ImageAssetResponse> uploadImage({
    required File imageFile,
    required String sourceType,
  }) async {
    final headers = await _authHeaders();
    final request = http.MultipartRequest(
      'POST',
      endpoint('/api/v1/assets/images'),
    )
      ..headers.addAll(headers)
      ..fields['variantType'] = 'compressed_recognition'
      ..fields['isPrimaryRecognitionAsset'] = 'true'
      ..fields['sourceType'] = sourceType
      ..files.add(
        await http.MultipartFile.fromPath(
          'file',
          imageFile.path,
          contentType: _imageContentType(imageFile.path),
        ),
      );

    final streamed = await _httpClient.send(request).timeout(timeout);
    final response = await http.Response.fromStream(streamed);
    final data = _decodeData(response);
    return ImageAssetResponse.fromJson(data);
  }

  Future<CreateSessionResponse> createSession({
    required String assetId,
    ApiSubjectSelection? initialSubjectSelection,
  }) async {
    final body = <String, dynamic>{
      'assetId': assetId,
      'entrySource': 'android_app',
      'categoryHint': 'shoe',
      if (initialSubjectSelection != null)
        'initialSubjectSelection': initialSubjectSelection.toJson(
          selectionSource: 'user_initial',
        ),
    };
    final data = await _postJson('/api/v1/sessions', body);
    return CreateSessionResponse.fromJson(data);
  }

  Future<CreateSessionResponse> createTextSession({
    required String message,
  }) async {
    final data = await _postJson('/api/v1/sessions/text', {
      'message': message,
      'entrySource': 'android_app',
      'categoryHint': 'shoe',
    });
    return CreateSessionResponse.fromJson(data);
  }

  Future<CandidateListResponse> getCandidates(String sessionId) async {
    final response = await _httpClient
        .get(
          endpoint('/api/v1/sessions/$sessionId/candidates'),
          headers: await _authHeaders(),
        )
        .timeout(timeout);
    return CandidateListResponse.fromJson(_decodeData(response));
  }

  Future<void> updateSubjectSelection({
    required String sessionId,
    required double left,
    required double top,
    required double width,
    required double height,
    String? assetId,
  }) async {
    final body = <String, dynamic>{
      if (assetId != null && assetId.isNotEmpty) 'assetId': assetId,
      'selectionSource': 'user_adjusted',
      'box': {
        'x': left,
        'y': top,
        'width': width,
        'height': height,
        'confidence': 1,
        'label': 'user_selected_subject',
      },
    };
    await _postJson('/api/v1/sessions/$sessionId/subject-selection', body);
  }

  Future<RefineCandidatesResponse> refineCandidates(String sessionId) async {
    final data = await _postJson(
      '/api/v1/sessions/$sessionId/candidates/refine',
      <String, dynamic>{},
    );
    return RefineCandidatesResponse.fromJson(data);
  }

  Future<CandidateListResponse> getMoreCandidates({
    required String sessionId,
    String? cursor,
    int limit = 30,
  }) async {
    final body = <String, dynamic>{'limit': limit};
    if (cursor != null && cursor.isNotEmpty) body['cursor'] = cursor;
    final data = await _postJson(
      '/api/v1/sessions/$sessionId/candidates/more',
      body,
    );
    return CandidateListResponse.fromJson(data);
  }

  Future<Map<String, dynamic>> getCandidateDetail(String candidateItemId) {
    return _getJson('/api/v1/candidates/$candidateItemId');
  }

  Future<CandidateListResponse> getSessionCart(String sessionId) async {
    final data = await _getJson('/api/v1/sessions/$sessionId/cart');
    return CandidateListResponse.fromJson(data);
  }

  Future<Map<String, dynamic>> shortlistCandidate({
    required String sessionId,
    required String candidateItemId,
    String source = 'mobile_left_swipe',
    int limit = 4,
  }) {
    return _postJson(
      '/api/v1/sessions/$sessionId/candidates/$candidateItemId/shortlist',
      {
        'source': source,
        'limit': limit,
      },
    );
  }

  Future<Map<String, dynamic>> removeCartCandidate({
    required String sessionId,
    required String candidateItemId,
  }) {
    return _deleteJson('/api/v1/sessions/$sessionId/cart/$candidateItemId');
  }

  Future<Map<String, dynamic>> getTrendOutfitRecommendations({
    required String sessionId,
    required String candidateItemId,
    int limit = 4,
  }) {
    return _postJson(
      '/api/v1/recommendations/trend-outfit',
      {
        'sessionId': sessionId,
        'candidateItemId': candidateItemId,
        'limit': limit,
      },
    );
  }

  Future<Map<String, dynamic>> getSuggestions(String sessionId) {
    return _getJson('/api/v1/sessions/$sessionId/suggestions');
  }

  Future<UserProfileResponse> getUserProfile() async {
    final data = await _getJson('/api/v1/users/me/profile');
    return UserProfileResponse.fromJson(data);
  }

  Future<UserProfileBlock> createUserProfileBlock({
    required String blockType,
    required String scope,
    required Map<String, dynamic> payload,
    String source = 'user_edit',
    double confidence = 1,
    String? sensitivity,
  }) async {
    final data = await _postJson('/api/v1/users/me/profile/blocks', {
      'blockType': blockType,
      'scope': scope,
      'payload': payload,
      'source': source,
      'confidence': confidence,
      if (sensitivity != null) 'sensitivity': sensitivity,
    });
    return UserProfileBlock.fromJson(data);
  }

  Future<UserProfileBlock> updateUserProfileBlock({
    required String blockId,
    required String blockType,
    required String scope,
    required Map<String, dynamic> payload,
    String? sensitivity,
  }) async {
    final data = await _patchJson('/api/v1/users/me/profile/blocks/$blockId', {
      'blockType': blockType,
      'scope': scope,
      'payload': payload,
      if (sensitivity != null) 'sensitivity': sensitivity,
    });
    return UserProfileBlock.fromJson(data);
  }

  Future<void> deleteUserProfileBlock(String blockId) async {
    await _deleteJson('/api/v1/users/me/profile/blocks/$blockId');
  }

  Future<String?> getShoeSizePreference(
      {String deviceId = 'mobile_mvp'}) async {
    final data =
        await _getJson('/api/v1/preferences/shoe-size?deviceId=$deviceId');
    final shoeSize = data['shoeSize'];
    return shoeSize?.toString();
  }

  Future<void> saveShoeSizePreference({
    required String shoeSize,
    String deviceId = 'mobile_mvp',
  }) async {
    await _postJson('/api/v1/preferences/shoe-size', {
      'deviceId': deviceId,
      'shoeSize': shoeSize,
    });
  }

  Future<TurnSubmitResponse> submitTurn({
    required String sessionId,
    required String message,
  }) async {
    final data = await _postJson('/api/v1/sessions/$sessionId/turns', {
      'message': message,
    });
    return TurnSubmitResponse.fromJson(data);
  }

  Future<List<BackendCandidateItem>> searchShoesByText(String text) async {
    final keywords = text
        .split(RegExp(r'[\s,，。；;]+'))
        .map((part) => part.trim())
        .where((part) => part.isNotEmpty)
        .toList(growable: false);

    if (keywords.isEmpty) return [];

    final data = await _postJson('/api/v1/search/shoes', {
      'keywords': keywords,
      'filters': _filtersFromText(text),
    });
    final candidates = _asList(data['candidates']);
    return [
      for (var index = 0; index < candidates.length; index += 1)
        BackendCandidateItem.fromJson(_asMap(candidates[index]), index),
    ];
  }

  Future<Map<String, dynamic>> _postJson(
    String path,
    Map<String, dynamic> body,
  ) async {
    final headers = await _jsonHeaders();
    final response = await _httpClient
        .post(
          endpoint(path),
          headers: headers,
          body: jsonEncode(body),
        )
        .timeout(timeout);
    return _decodeData(response);
  }

  Future<Map<String, dynamic>> _patchJson(
    String path,
    Map<String, dynamic> body,
  ) async {
    final headers = await _jsonHeaders();
    final response = await _httpClient
        .patch(
          endpoint(path),
          headers: headers,
          body: jsonEncode(body),
        )
        .timeout(timeout);
    return _decodeData(response);
  }

  Future<Map<String, dynamic>> _getJson(String path) async {
    final response = await _httpClient
        .get(endpoint(path), headers: await _authHeaders())
        .timeout(timeout);
    return _decodeData(response);
  }

  Future<Map<String, dynamic>> _deleteJson(String path) async {
    final response = await _httpClient
        .delete(endpoint(path), headers: await _authHeaders())
        .timeout(timeout);
    return _decodeData(response);
  }

  Future<Map<String, String>> _jsonHeaders() async {
    return {
      'Content-Type': 'application/json',
      ...await _authHeaders(),
    };
  }

  Future<Map<String, String>> _authHeaders() async {
    final token = await _ensureAuthToken();
    if (token == null || token.isEmpty) return const {};
    return {'Authorization': 'Bearer $token'};
  }

  Future<String?> _ensureAuthToken() async {
    if (!enableAutoAuth) return null;
    final cached = _accessToken;
    if (cached != null && cached.isNotEmpty) return cached;

    final pending = _pendingAuth;
    if (pending != null) return pending;

    final authFuture = _loginOrRegisterDeviceUser();
    _pendingAuth = authFuture;
    try {
      _accessToken = await authFuture;
      return _accessToken;
    } finally {
      _pendingAuth = null;
    }
  }

  Future<String?> _loginOrRegisterDeviceUser() async {
    try {
      return _tokenFromAuthResponse(
        await _postJsonWithoutAuth('/api/v1/auth/login', {
          'email': _deviceEmail,
          'password': _devicePassword,
        }),
      );
    } on ShoppingApiException catch (error) {
      if (error.code != 'AUTH_INVALID_CREDENTIALS') rethrow;
    }

    try {
      return _tokenFromAuthResponse(
        await _postJsonWithoutAuth('/api/v1/auth/register', {
          'email': _deviceEmail,
          'password': _devicePassword,
          'displayName': 'Mobile MVP User',
        }),
      );
    } on ShoppingApiException catch (error) {
      if (error.code != 'AUTH_EMAIL_ALREADY_REGISTERED') rethrow;
      return _tokenFromAuthResponse(
        await _postJsonWithoutAuth('/api/v1/auth/login', {
          'email': _deviceEmail,
          'password': _devicePassword,
        }),
      );
    }
  }

  Future<Map<String, dynamic>> _postJsonWithoutAuth(
    String path,
    Map<String, dynamic> body,
  ) async {
    final response = await _httpClient
        .post(
          endpoint(path),
          headers: const {'Content-Type': 'application/json'},
          body: jsonEncode(body),
        )
        .timeout(timeout);
    return _decodeData(response);
  }

  String? _tokenFromAuthResponse(Map<String, dynamic> data) {
    final token = data['accessToken']?.toString();
    return token == null || token.isEmpty ? null : token;
  }

  Map<String, dynamic> _decodeData(http.Response response) {
    final decoded = jsonDecode(response.body) as Map<String, dynamic>;
    if (response.statusCode < 200 || response.statusCode >= 300) {
      final error = decoded['error'];
      final code = error is Map ? error['code'] : null;
      throw ShoppingApiException(
        code: code?.toString() ?? 'HTTP_${response.statusCode}',
        message: response.body,
      );
    }
    final success = decoded['success'];
    if (success == false) {
      final error = decoded['error'];
      throw ShoppingApiException(
        code: error is Map
            ? error['code']?.toString() ?? 'API_ERROR'
            : 'API_ERROR',
        message: error is Map
            ? error['message']?.toString() ?? response.body
            : response.body,
      );
    }
    return _asMap(decoded['data']);
  }

  static Map<String, dynamic> _filtersFromText(String text) {
    final filters = <String, dynamic>{};
    final priceMax = _extractPriceMax(text);
    if (priceMax != null) filters['priceMax'] = priceMax;
    if (text.contains('有货') || text.contains('现货')) filters['stockOnly'] = true;
    if (text.contains('最低') || text.contains('低价') || text.contains('便宜')) {
      filters['sortRule'] = 'price_asc';
    }
    return filters;
  }

  static String? _extractPriceMax(String text) {
    final explicitCurrency = RegExp(
      r'(?:预算|价格|价位|不超过|低于|少于|控制在|最多|最高)?\s*(\d{2,5})\s*(?:元|块|rmb|RMB|¥)',
    ).firstMatch(text);
    if (explicitCurrency != null) return explicitCurrency.group(1);

    final explicitBudget = RegExp(
      r'(?:预算|价格|价位|不超过|低于|少于|控制在|最多|最高)\D{0,8}(\d{2,5})',
    ).firstMatch(text);
    if (explicitBudget != null) return explicitBudget.group(1);

    final rangeLimit = RegExp(r'(\d{3,5})\s*(?:以内|以下|内)').firstMatch(text);
    return rangeLimit?.group(1);
  }
}

class ShoppingApiException implements Exception {
  ShoppingApiException({required this.code, required this.message});

  final String code;
  final String message;

  @override
  String toString() => '$code: $message';
}

class ImageAssetResponse {
  const ImageAssetResponse({
    required this.assetId,
    required this.assetGroupId,
  });

  final String assetId;
  final String assetGroupId;

  factory ImageAssetResponse.fromJson(Map<String, dynamic> json) {
    return ImageAssetResponse(
      assetId: json['assetId']?.toString() ?? '',
      assetGroupId: json['assetGroupId']?.toString() ?? '',
    );
  }
}

class ApiSubjectSelection {
  const ApiSubjectSelection({
    required this.left,
    required this.top,
    required this.width,
    required this.height,
  });

  final double left;
  final double top;
  final double width;
  final double height;

  Map<String, dynamic> toJson({required String selectionSource}) => {
        'selectionSource': selectionSource,
        'box': {
          'x': left,
          'y': top,
          'width': width,
          'height': height,
          'confidence': 1,
          'label': 'user_selected_subject',
        },
      };
}

class CreateSessionResponse {
  const CreateSessionResponse({
    required this.sessionId,
    this.assistantMessage,
    this.intent,
    this.stateChangingTurn = true,
  });

  final String sessionId;
  final String? assistantMessage;
  final String? intent;
  final bool stateChangingTurn;

  factory CreateSessionResponse.fromJson(Map<String, dynamic> json) {
    final session = _asMap(json['session']);
    final textQuery = _asMap(json['textQuery']);
    final conversationState = _asMap(json['conversationState']);
    final stateChangingTurn = conversationState['stateChangingTurn'] ??
        textQuery['stateChangingTurn'];
    return CreateSessionResponse(
      sessionId: session['sessionId']?.toString() ?? '',
      assistantMessage: json['assistantMessage']?.toString(),
      intent: json['intent']?.toString() ?? textQuery['intent']?.toString(),
      stateChangingTurn: stateChangingTurn is bool ? stateChangingTurn : true,
    );
  }
}

class RefineCandidatesResponse {
  const RefineCandidatesResponse({
    required this.status,
    this.candidateSnapshotId,
  });

  final String status;
  final String? candidateSnapshotId;

  bool get isReady => status == 'ready' || status == 'degraded_ready';
  bool get isPending => status == 'tag_pending';
  bool get isFailed => status == 'tag_failed';

  factory RefineCandidatesResponse.fromJson(Map<String, dynamic> json) {
    final refine = _asMap(json['refine']);
    return RefineCandidatesResponse(
      status: refine['status']?.toString() ?? '',
      candidateSnapshotId: refine['candidateSnapshotId']?.toString(),
    );
  }
}

class TurnSubmitResponse {
  const TurnSubmitResponse({
    required this.candidates,
    required this.assistantMessage,
    required this.intent,
    required this.stateChangingTurn,
  });

  final CandidateListResponse candidates;
  final String assistantMessage;
  final String intent;
  final bool stateChangingTurn;

  factory TurnSubmitResponse.fromJson(Map<String, dynamic> json) {
    final turn = _asMap(json['turn']);
    final parsedFilter = _asMap(turn['parsedFilter']);
    final conversationState = _asMap(json['conversationState']);
    final intent = parsedFilter['intent']?.toString() ?? '';
    final stateChangingTurn = conversationState['stateChangingTurn'];
    return TurnSubmitResponse(
      candidates: CandidateListResponse.fromJson(_asMap(json['candidates'])),
      assistantMessage: json['assistantMessage']?.toString() ?? '',
      intent: intent,
      stateChangingTurn: stateChangingTurn is bool
          ? stateChangingTurn
          : intent == 'refine_filter' || intent == 'reset_filter',
    );
  }
}

class UserProfileResponse {
  const UserProfileResponse({
    required this.userId,
    required this.blocks,
  });

  final String userId;
  final List<UserProfileBlock> blocks;

  factory UserProfileResponse.empty() {
    return const UserProfileResponse(userId: '', blocks: []);
  }

  factory UserProfileResponse.fromJson(Map<String, dynamic> json) {
    final blocks = _asList(json['blocks']);
    return UserProfileResponse(
      userId: json['userId']?.toString() ?? '',
      blocks: [
        for (var index = 0; index < blocks.length; index += 1)
          UserProfileBlock.fromJson(_asMap(blocks[index])),
      ],
    );
  }

  UserProfileBlock? findBlock(String blockType, String scope) {
    for (final block in blocks) {
      if (block.blockType == blockType &&
          block.scope == scope &&
          block.status == 'active') {
        return block;
      }
    }
    return null;
  }
}

class UserProfileBlock {
  const UserProfileBlock({
    required this.blockId,
    required this.blockType,
    required this.scope,
    required this.payload,
    required this.sensitivity,
    required this.status,
    this.updatedAt,
  });

  final String blockId;
  final String blockType;
  final String scope;
  final Map<String, dynamic> payload;
  final String sensitivity;
  final String status;
  final String? updatedAt;

  factory UserProfileBlock.fromJson(Map<String, dynamic> json) {
    return UserProfileBlock(
      blockId: json['blockId']?.toString() ?? '',
      blockType: json['blockType']?.toString() ?? '',
      scope: json['scope']?.toString() ?? 'global',
      payload: _asMap(json['payload']),
      sensitivity: json['sensitivity']?.toString() ?? 'low',
      status: json['status']?.toString() ?? 'active',
      updatedAt: json['updatedAt']?.toString(),
    );
  }
}

class CandidateListResponse {
  const CandidateListResponse({
    required this.candidateSnapshotId,
    required this.items,
    required this.nextCursor,
    required this.hasMore,
  });

  final String candidateSnapshotId;
  final List<BackendCandidateItem> items;
  final String? nextCursor;
  final bool hasMore;

  factory CandidateListResponse.fromJson(Map<String, dynamic> json) {
    final items = _asList(json['items']);
    final cursor = _asMap(json['cursor']);
    return CandidateListResponse(
      candidateSnapshotId: json['candidateSnapshotId']?.toString() ?? '',
      nextCursor: cursor['nextCursor']?.toString(),
      hasMore: cursor['hasMore'] is bool ? cursor['hasMore'] as bool : false,
      items: [
        for (var index = 0; index < items.length; index += 1)
          BackendCandidateItem.fromJson(_asMap(items[index]), index),
      ],
    );
  }
}

class BackendCandidateItem {
  const BackendCandidateItem({
    required this.candidateItemId,
    required this.title,
    required this.platformName,
    required this.amount,
    required this.currency,
    required this.shopName,
    required this.shopType,
    required this.stockStatus,
    required this.coverImageUrl,
    required this.productUrl,
    required this.platformProductId,
    required this.platformBrandId,
    required this.recommendationReason,
    required this.matchSummary,
    required this.normalizedAttributes,
    required this.commerceMeta,
    required this.sortSignals,
    required this.rawPayload,
    required this.decisionTags,
    required this.decisionSupport,
  });

  final String candidateItemId;
  final String title;
  final String platformName;
  final double amount;
  final String currency;
  final String shopName;
  final String shopType;
  final String stockStatus;
  final String coverImageUrl;
  final String productUrl;
  final String? platformProductId;
  final String? platformBrandId;
  final List<String> recommendationReason;
  final Map<String, dynamic> matchSummary;
  final Map<String, dynamic> normalizedAttributes;
  final Map<String, dynamic> commerceMeta;
  final Map<String, dynamic> sortSignals;
  final Map<String, dynamic> rawPayload;
  final List<String> decisionTags;
  final Map<String, dynamic> decisionSupport;

  factory BackendCandidateItem.fromJson(Map<String, dynamic> json, int index) {
    final price = _asMap(json['price']);
    final rawDecisionTags = _asList(json['decisionTags']);
    final normalizedAttributes = _asMap(json['normalizedAttributes']);
    return BackendCandidateItem(
      candidateItemId: json['candidateItemId']?.toString() ??
          json['id']?.toString() ??
          'remote-$index',
      title: json['title']?.toString() ?? '未命名商品',
      platformName: json['platformName']?.toString() ?? '平台',
      amount: _toDouble(price['amount'] ?? json['amount']),
      currency: price['currency']?.toString() ??
          json['currency']?.toString() ??
          'CNY',
      shopName: json['shopName']?.toString() ?? '',
      shopType: json['shopType']?.toString() ?? '',
      stockStatus: json['stockStatus']?.toString() ?? 'unknown',
      coverImageUrl: json['coverImageUrl']?.toString() ?? '',
      productUrl: json['productUrl']?.toString() ?? '',
      platformProductId: _nullableString(
        json['platformProductId'] ?? normalizedAttributes['platformProductId'],
      ),
      platformBrandId: _nullableString(
        json['platformBrandId'] ?? normalizedAttributes['platformBrandId'],
      ),
      recommendationReason: [
        for (final item in _asList(json['recommendationReason']))
          item.toString(),
      ],
      matchSummary: _asMap(json['matchSummary']),
      normalizedAttributes: normalizedAttributes,
      commerceMeta: _asMap(json['commerceMeta']),
      sortSignals: _asMap(json['sortSignals']),
      rawPayload: _asMap(json['rawPayload']),
      decisionTags: [
        for (final item in rawDecisionTags)
          if (item is Map && item['label'] != null)
            item['label'].toString()
          else
            item.toString(),
      ],
      decisionSupport: _asMap(json['decisionSupport']),
    );
  }
}

Map<String, dynamic> _asMap(Object? value) {
  if (value is Map<String, dynamic>) return value;
  if (value is Map) {
    return value.map((key, item) => MapEntry(key.toString(), item));
  }
  return <String, dynamic>{};
}

List<Object?> _asList(Object? value) {
  if (value is List) return value;
  return const [];
}

double _toDouble(Object? value) {
  if (value is num) return value.toDouble();
  if (value is String) return double.tryParse(value) ?? 0;
  return 0;
}

String? _nullableString(Object? value) {
  final normalized = value?.toString().trim();
  return normalized == null || normalized.isEmpty ? null : normalized;
}

MediaType _imageContentType(String path) {
  final lower = path.toLowerCase();
  if (lower.endsWith('.png')) return MediaType('image', 'png');
  if (lower.endsWith('.webp')) return MediaType('image', 'webp');
  return MediaType('image', 'jpeg');
}
