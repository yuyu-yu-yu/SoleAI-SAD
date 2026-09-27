import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';

class ShoppingApiClient {
  ShoppingApiClient({
    required this.baseUrl,
    http.Client? httpClient,
    this.timeout = const Duration(seconds: 12),
  }) : _httpClient = httpClient ?? http.Client();

  final String baseUrl;
  final Duration timeout;
  final http.Client _httpClient;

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
    final request = http.MultipartRequest(
      'POST',
      endpoint('/api/v1/assets/images'),
    )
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
  }) async {
    final data = await _postJson('/api/v1/sessions', {
      'assetId': assetId,
      'entrySource': 'android_app',
      'categoryHint': 'shoe',
    });
    return CreateSessionResponse.fromJson(data);
  }

  Future<CandidateListResponse> getCandidates(String sessionId) async {
    final response = await _httpClient
        .get(endpoint('/api/v1/sessions/$sessionId/candidates'))
        .timeout(timeout);
    return CandidateListResponse.fromJson(_decodeData(response));
  }

  Future<Map<String, dynamic>> getCandidateDetail(String candidateItemId) {
    return _getJson('/api/v1/candidates/$candidateItemId');
  }

  Future<Map<String, dynamic>> getSuggestions(String sessionId) {
    return _getJson('/api/v1/sessions/$sessionId/suggestions');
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

  Future<CandidateListResponse> submitTurn({
    required String sessionId,
    required String message,
  }) async {
    final data = await _postJson('/api/v1/sessions/$sessionId/turns', {
      'message': message,
    });
    return CandidateListResponse.fromJson(_asMap(data['candidates']));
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
    final response = await _httpClient
        .post(
          endpoint(path),
          headers: const {'Content-Type': 'application/json'},
          body: jsonEncode(body),
        )
        .timeout(timeout);
    return _decodeData(response);
  }

  Future<Map<String, dynamic>> _getJson(String path) async {
    final response = await _httpClient.get(endpoint(path)).timeout(timeout);
    return _decodeData(response);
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
    final priceMatch = RegExp(r'(\d{2,5})\s*(?:元|块|以内|以下|内)?').firstMatch(text);
    if (priceMatch != null) filters['priceMax'] = priceMatch.group(1);
    if (text.contains('有货') || text.contains('现货')) filters['stockOnly'] = true;
    if (text.contains('最低') || text.contains('低价') || text.contains('便宜')) {
      filters['sortRule'] = 'price_asc';
    }
    return filters;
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

class CreateSessionResponse {
  const CreateSessionResponse({required this.sessionId});

  final String sessionId;

  factory CreateSessionResponse.fromJson(Map<String, dynamic> json) {
    final session = _asMap(json['session']);
    return CreateSessionResponse(
      sessionId: session['sessionId']?.toString() ?? '',
    );
  }
}

class CandidateListResponse {
  const CandidateListResponse({
    required this.candidateSnapshotId,
    required this.items,
  });

  final String candidateSnapshotId;
  final List<BackendCandidateItem> items;

  factory CandidateListResponse.fromJson(Map<String, dynamic> json) {
    final items = _asList(json['items']);
    return CandidateListResponse(
      candidateSnapshotId: json['candidateSnapshotId']?.toString() ?? '',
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
    required this.recommendationReason,
    required this.matchSummary,
    required this.normalizedAttributes,
    required this.commerceMeta,
    required this.sortSignals,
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
  final List<String> recommendationReason;
  final Map<String, dynamic> matchSummary;
  final Map<String, dynamic> normalizedAttributes;
  final Map<String, dynamic> commerceMeta;
  final Map<String, dynamic> sortSignals;
  final List<String> decisionTags;
  final Map<String, dynamic> decisionSupport;

  factory BackendCandidateItem.fromJson(Map<String, dynamic> json, int index) {
    final price = _asMap(json['price']);
    final rawDecisionTags = _asList(json['decisionTags']);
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
      recommendationReason: [
        for (final item in _asList(json['recommendationReason']))
          item.toString(),
      ],
      matchSummary: _asMap(json['matchSummary']),
      normalizedAttributes: _asMap(json['normalizedAttributes']),
      commerceMeta: _asMap(json['commerceMeta']),
      sortSignals: _asMap(json['sortSignals']),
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

MediaType _imageContentType(String path) {
  final lower = path.toLowerCase();
  if (lower.endsWith('.png')) return MediaType('image', 'png');
  if (lower.endsWith('.webp')) return MediaType('image', 'webp');
  return MediaType('image', 'jpeg');
}
