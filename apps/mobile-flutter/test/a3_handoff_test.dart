import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shopping_assistant_mobile/core/services/product_app_jump_service.dart';
import 'package:shopping_assistant_mobile/core/widgets/product_app_jump_button.dart';

class _Recorder implements ProductAppJumpClient {
  int launches = 0;
  @override
  ProductAppJumpSupport supportFor(String platform) =>
      const ProductAppJumpSupport(supported: true, appLabel: '淘宝');
  @override
  Future<ProductAppJumpResult> launchProduct(
      ProductAppJumpRequest request) async {
    launches++;
    return const ProductAppJumpResult(ProductAppJumpStatus.launched);
  }
}

void main() {
  for (final mode in [
    'confirm',
    'review',
    'cancel',
    'stale',
    'blocked',
    'network',
    'expired'
  ]) {
    testWidgets('handoff $mode', (t) async {
      final recorder = _Recorder();
      var calls = 0;
      await t.pumpWidget(MaterialApp(
          home: Scaffold(
              body: ProductAppJumpButton(
                  platform: 'taobao',
                  productId: '101',
                  candidateItemId: 'item',
                  client: recorder,
                  checkHandoff: (id) async {
                    calls++;
                    if (mode == 'network') throw Exception('offline');
                    return {
                      'action': mode == 'review' || mode == 'blocked'
                          ? mode
                          : 'confirm',
                      'candidateItemId': mode == 'stale' ? 'other' : id,
                      'platform': 'taobao',
                      'currency': 'CNY',
                      'reason': 'OUT_OF_STOCK',
                      'deliveredTotalFen': 19400,
                      'skuId': '42',
                      'deliveryContext': 'Shanghai',
                      'expiresAt': DateTime.now()
                          .add(Duration(seconds: mode == 'expired' ? -2 : 40))
                          .toIso8601String()
                    };
                  }))));
      await t.tap(find.byKey(const ValueKey('product-app-jump-button')));
      await t.pump();
      await t.pump(const Duration(milliseconds: 400));
      expect(calls, 1);
      expect(recorder.launches, 0);
      if (mode == 'confirm' || mode == 'cancel') {
        expect(find.textContaining('194.00'), findsOneWidget);
        await t.tap(find.text(mode == 'cancel' ? '取消' : '确认前往'));
      } else if (mode == 'review') {
        expect(find.textContaining('194.00'), findsNothing);
        await t.tap(find.text('仅去平台查价'));
      } else {
        expect(find.byType(AlertDialog), findsNothing);
      }
      await t.pumpAndSettle();
      expect(recorder.launches, mode == 'confirm' || mode == 'review' ? 1 : 0);
    });
  }
}
