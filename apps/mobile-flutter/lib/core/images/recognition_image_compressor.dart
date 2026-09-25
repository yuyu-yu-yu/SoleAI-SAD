import 'dart:io';

import 'package:flutter_image_compress/flutter_image_compress.dart';

class CompressedRecognitionImage {
  const CompressedRecognitionImage({
    required this.file,
    required this.originalBytes,
    required this.compressedBytes,
    required this.targetLongEdge,
    required this.quality,
    required this.usedFallback,
  });

  final File file;
  final int originalBytes;
  final int compressedBytes;
  final int targetLongEdge;
  final int quality;
  final bool usedFallback;

  double get ratio {
    if (originalBytes <= 0) return 1;
    return compressedBytes / originalBytes;
  }
}

class RecognitionImageCompressor {
  const RecognitionImageCompressor._();

  static const int maxRecognitionBytes = 900 * 1024;

  static Future<CompressedRecognitionImage> compress(File source) async {
    final originalBytes = await source.length();
    const attempts = [
      _CompressionAttempt(longEdge: 1280, quality: 72),
      _CompressionAttempt(longEdge: 1120, quality: 66),
      _CompressionAttempt(longEdge: 960, quality: 60),
    ];

    _CompressionResult? best;
    for (final attempt in attempts) {
      final bytes = await FlutterImageCompress.compressWithFile(
        source.path,
        minWidth: attempt.longEdge,
        minHeight: attempt.longEdge,
        quality: attempt.quality,
        format: CompressFormat.jpeg,
        keepExif: false,
        autoCorrectionAngle: true,
      );
      if (bytes == null || bytes.isEmpty) continue;

      final result = _CompressionResult(
        bytes: bytes,
        targetLongEdge: attempt.longEdge,
        quality: attempt.quality,
      );
      best = result;
      if (bytes.length <= maxRecognitionBytes) break;
    }

    if (best == null) {
      return CompressedRecognitionImage(
        file: source,
        originalBytes: originalBytes,
        compressedBytes: originalBytes,
        targetLongEdge: 0,
        quality: 0,
        usedFallback: true,
      );
    }

    final targetFile = File(_targetPath());
    await targetFile.writeAsBytes(best.bytes, flush: true);
    return CompressedRecognitionImage(
      file: targetFile,
      originalBytes: originalBytes,
      compressedBytes: best.bytes.length,
      targetLongEdge: best.targetLongEdge,
      quality: best.quality,
      usedFallback: false,
    );
  }

  static String _targetPath() {
    final separator = Platform.pathSeparator;
    final stamp = DateTime.now().microsecondsSinceEpoch;
    return '${Directory.systemTemp.path}${separator}shopping-assistant-recognition-$stamp.jpg';
  }
}

class _CompressionAttempt {
  const _CompressionAttempt({
    required this.longEdge,
    required this.quality,
  });

  final int longEdge;
  final int quality;
}

class _CompressionResult {
  const _CompressionResult({
    required this.bytes,
    required this.targetLongEdge,
    required this.quality,
  });

  final List<int> bytes;
  final int targetLongEdge;
  final int quality;
}
