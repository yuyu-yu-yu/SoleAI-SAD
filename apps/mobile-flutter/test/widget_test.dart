import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shopping_assistant_mobile/main.dart';

void main() {
  testWidgets('shows MVP entry actions', (WidgetTester tester) async {
    await tester.pumpWidget(const ShoppingAssistantApp());

    expect(find.text('拍照检索'), findsOneWidget);
    expect(find.text('从相册选择'), findsOneWidget);
    expect(find.text('你想要的都能拍'), findsOneWidget);
    expect(find.byIcon(Icons.mic_rounded), findsOneWidget);
  });
}
