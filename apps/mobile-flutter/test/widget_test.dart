import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shopping_assistant_mobile/main.dart';

void main() {
  testWidgets('shows chat composer actions', (WidgetTester tester) async {
    await tester.pumpWidget(const ShoppingAssistantApp());

    expect(find.text('SoleAI'), findsWidgets);
    expect(find.text('历史最低价'), findsNothing);
    expect(find.text('降价提醒'), findsNothing);
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is Icon &&
            (widget.icon == Icons.camera_alt ||
                widget.icon == Icons.camera_alt_outlined),
      ),
      findsOneWidget,
    );
    expect(find.byIcon(Icons.mic_rounded), findsOneWidget);
  });
}
