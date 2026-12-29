import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shopping_assistant_mobile/core/api/api_client.dart';
import 'package:shopping_assistant_mobile/main.dart';

DemoCandidate _demoCandidate(String id, {double amount = 199}) {
  return DemoCandidate(
    candidateItemId: id,
    title: 'Shoe $id',
    platform: 'taobao',
    amount: amount,
    stockStatus: StockStatus.inStock,
    reason: 'match',
    matchScore: 0.9,
    rating: 4.8,
    material: 'mesh',
    materialScore: 88,
    breathabilityScore: 80,
    dailyScore: 85,
    decisionTags: const ['有货'],
    detailBullets: const ['test bullet'],
    accentColor: const Color(0xFF8BFFD9),
  );
}

void main() {
  testWidgets(
      'STALE_VIEW refreshes session+candidates, keeps unsent draft, and resubmits with a new operationId',
      (WidgetTester tester) async {
    final sentTurnPayloads = <Map<String, dynamic>>[];
    var turnCalls = 0;

    final mockHttp = MockClient((request) async {
      final path = request.url.path;
      if (path == '/api/v1/sessions/s-a3/turns') {
        turnCalls += 1;
        final body = jsonDecode(request.body) as Map<String, dynamic>;
        sentTurnPayloads.add(body);
        if (turnCalls == 1) {
          return http.Response(
            jsonEncode({
              'success': false,
              'requestId': 'req-b',
              'data': null,
              'error': {
                'code': 'STALE_VIEW',
                'message': 'STALE_VIEW',
                'details': {
                  'currentView': {
                    'sessionId': 's-a3',
                    'revision': 13,
                    'cropId': 'crop-a',
                    'candidateSnapshotId': 'snap-4',
                  },
                },
              },
            }),
            409,
          );
        }
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-b2',
            'data': {
              'view': {
                'sessionId': 's-a3',
                'revision': 14,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-5',
              },
              'operationId': body['operationId'],
              'replayed': false,
              'turn': {'turnIndex': 5, 'turnId': 'turn-5'},
              'effectiveFilter': {
                'platformsExclude': ['xianyu'],
                'priceMax': '200',
              },
              'candidates': {
                'candidateSnapshotId': 'snap-5',
                'items': [
                  {'candidateItemId': 'Tao5', 'title': 'Shoe Tao5', 'amount': 189},
                ],
              },
            },
          }),
          200,
        );
      }
      if (path == '/api/v1/sessions/s-a3') {
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-get-sess',
            'data': {
              'view': {
                'sessionId': 's-a3',
                'revision': 13,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-4',
              },
              'session': {'sessionId': 's-a3'},
              'activeFilter': {
                'platformsExclude': ['xianyu'],
                'priceMax': null,
              },
              'candidateSummary': {'candidateSnapshotId': 'snap-4', 'candidateCount': 2},
            },
          }),
          200,
        );
      }
      if (path == '/api/v1/sessions/s-a3/candidates') {
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-get-cand',
            'data': {
              'view': {
                'sessionId': 's-a3',
                'revision': 13,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-4',
              },
              'candidateSnapshotId': 'snap-4',
              'items': [
                {'candidateItemId': 'Tao4', 'title': 'Shoe Tao4', 'amount': 189},
                {'candidateItemId': 'Mall4', 'title': 'Shoe Mall4', 'amount': 219},
              ],
            },
          }),
          200,
        );
      }
      return http.Response(jsonEncode({'success': true, 'data': {}}), 200);
    });

    final submitter = RequirementSubmitter(
      apiBaseUrl: 'http://127.0.0.1:18080',
      backendEnabled: true,
      apiClient: ShoppingApiClient(
        baseUrl: 'http://127.0.0.1:18080',
        httpClient: mockHttp,
        enableAutoAuth: false,
      ),
      operationIdRandom: Random(7),
    );
    SessionViewSnapshot? latestView;

    await tester.pumpWidget(
      MaterialApp(
        home: FigmaResultsPage(
          remoteSessionId: 's-a3',
          remoteCandidates: [_demoCandidate('Init1'), _demoCandidate('Init2')],
          initialView: const SessionViewSnapshot(
            sessionId: 's-a3',
            revision: 12,
            cropId: 'crop-a',
            candidateSnapshotId: 'snap-3',
          ),
          playInitialRevealAnimation: false,
          submitter: submitter,
          onViewChanged: (view) => latestView = view,
        ),
      ),
    );
    await tester.pumpAndSettle();

    // User types budget turn and submits
    await tester.enterText(find.byType(TextField), '预算不超过200元');
    await tester.tap(find.byIcon(Icons.arrow_forward_rounded));
    await tester.pumpAndSettle();

    // First request used rev 12 and hit STALE_VIEW; draft must be preserved and view synced to rev 13
    expect(sentTurnPayloads, hasLength(1));
    expect(sentTurnPayloads[0]['expectedRevision'], 12);
    expect(sentTurnPayloads[0]['sourceCandidateSnapshotId'], 'snap-3');
    expect(find.byKey(const ValueKey('stale-view-banner')), findsOneWidget);
    expect(find.text('排除闲鱼'), findsOneWidget);
    expect(latestView?.revision, 13);
    final field = tester.widget<TextField>(find.byType(TextField));
    expect(field.controller?.text, '预算不超过200元');

    // User confirms and submits again -> MUST generate a NEW operationId on rev 13
    await tester.tap(find.byIcon(Icons.arrow_forward_rounded));
    await tester.pumpAndSettle();

    expect(sentTurnPayloads, hasLength(2));
    expect(sentTurnPayloads[1]['expectedRevision'], 13);
    expect(sentTurnPayloads[1]['sourceCandidateSnapshotId'], 'snap-4');
    expect(
      sentTurnPayloads[1]['operationId'],
      isNot(sentTurnPayloads[0]['operationId']),
    );
    expect(latestView?.revision, 14);
    expect(latestView?.candidateSnapshotId, 'snap-5');
    expect(find.text('排除闲鱼'), findsOneWidget);
    expect(find.text('≤ ¥200'), findsOneWidget);
    expect(find.text('Shoe Tao5'), findsOneWidget);
  });

  testWidgets(
      'WRITE_BUSY (503) preserves frozen operationId on retry and OPERATION_ID_REUSED stops retry',
      (WidgetTester tester) async {
    final sentTurnPayloads = <Map<String, dynamic>>[];
    var mode = 'busy';

    final mockHttp = MockClient((request) async {
      if (request.url.path == '/api/v1/sessions/s-a3/turns') {
        final body = jsonDecode(request.body) as Map<String, dynamic>;
        sentTurnPayloads.add(body);
        if (mode == 'busy') {
          mode = 'ok';
          return http.Response(
            jsonEncode({
              'success': false,
              'requestId': 'req-busy',
              'data': null,
              'error': {'code': 'WRITE_BUSY', 'message': 'WRITE_BUSY', 'details': {}},
            }),
            503,
          );
        }
        if (mode == 'ok') {
          mode = 'reused';
          return http.Response(
            jsonEncode({
              'success': true,
              'requestId': 'req-ok',
              'data': {
                'view': {
                  'sessionId': 's-a3',
                  'revision': 13,
                  'cropId': 'crop-a',
                  'candidateSnapshotId': 'snap-4',
                },
                'operationId': body['operationId'],
                'replayed': false,
                'turn': {'turnIndex': 4, 'turnId': 'turn-4'},
                'effectiveFilter': {'platformsExclude': ['xianyu']},
                'candidates': {
                  'candidateSnapshotId': 'snap-4',
                  'items': [
                    {'candidateItemId': 'Tao4', 'title': 'Shoe Tao4', 'amount': 189},
                  ],
                },
              },
            }),
            200,
          );
        }
        return http.Response(
          jsonEncode({
            'success': false,
            'requestId': 'req-reused',
            'data': null,
            'error': {
              'code': 'OPERATION_ID_REUSED',
              'message': 'OPERATION_ID_REUSED',
              'details': {},
            },
          }),
          409,
        );
      }
      return http.Response(jsonEncode({'success': true, 'data': {}}), 200);
    });

    final submitter = RequirementSubmitter(
      apiBaseUrl: 'http://127.0.0.1:18080',
      backendEnabled: true,
      apiClient: ShoppingApiClient(
        baseUrl: 'http://127.0.0.1:18080',
        httpClient: mockHttp,
        enableAutoAuth: false,
      ),
      operationIdRandom: Random(11),
    );

    await tester.pumpWidget(
      MaterialApp(
        home: FigmaResultsPage(
          remoteSessionId: 's-a3',
          remoteCandidates: [_demoCandidate('Init1')],
          initialView: const SessionViewSnapshot(
            sessionId: 's-a3',
            revision: 12,
            cropId: 'crop-a',
            candidateSnapshotId: 'snap-3',
          ),
          playInitialRevealAnimation: false,
          submitter: submitter,
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.enterText(find.byType(TextField), '不要二手');
    await tester.tap(find.byIcon(Icons.arrow_forward_rounded));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('retry-turn-button')), findsOneWidget);
    // Tap retry -> must replay exact same operationId and frozen payload
    await tester.tap(find.byKey(const ValueKey('retry-turn-button')));
    await tester.pumpAndSettle();

    expect(sentTurnPayloads, hasLength(2));
    expect(sentTurnPayloads[1]['operationId'], sentTurnPayloads[0]['operationId']);
    expect(sentTurnPayloads[1], equals(sentTurnPayloads[0]));
    expect(find.byKey(const ValueKey('retry-turn-button')), findsNothing);
    expect(find.text('Shoe Tao4'), findsOneWidget);

    // Next submit triggers OPERATION_ID_REUSED -> no retry button offered
    await tester.enterText(find.byType(TextField), '只看天猫');
    await tester.tap(find.byIcon(Icons.arrow_forward_rounded));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('retry-turn-button')), findsNothing);
    expect(find.byKey(const ValueKey('stale-view-banner')), findsOneWidget);
  });

  testWidgets(
      'S3r->S4 refine race discards mismatched pair and resyncs consistent S4 view',
      (WidgetTester tester) async {
    final decisions = <RefineAcceptanceDecision>[];
    var candidatesCallCount = 0;

    final mockHttp = MockClient((request) async {
      final path = request.url.path;
      if (path == '/api/v1/sessions/s-a3/candidates/refine') {
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-ref',
            'data': {
              'view': {
                'sessionId': 's-a3',
                'revision': 12,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-3r',
              },
              'refine': {'status': 'ready', 'candidateSnapshotId': 'snap-3r'},
              'productProfile': {'category': 'shoe', 'brand': 'StaleBrand'},
            },
          }),
          200,
        );
      }
      if (path == '/api/v1/sessions/s-a3/candidates') {
        candidatesCallCount += 1;
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-cand-$candidatesCallCount',
            'data': {
              'view': {
                'sessionId': 's-a3',
                'revision': 13,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-4',
              },
              'candidateSnapshotId': 'snap-4',
              'items': [
                {'candidateItemId': 'Tao4', 'title': 'Shoe Tao4', 'amount': 189},
              ],
            },
          }),
          200,
        );
      }
      if (path == '/api/v1/sessions/s-a3') {
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-sess-sync',
            'data': {
              'view': {
                'sessionId': 's-a3',
                'revision': 13,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-4',
              },
              'session': {'sessionId': 's-a3'},
              'activeFilter': {'priceMax': '200'},
              'productProfile': {'category': 'shoe', 'brand': 'Nike'},
            },
          }),
          200,
        );
      }
      return http.Response(jsonEncode({'success': true, 'data': {}}), 200);
    });

    final submitter = RequirementSubmitter(
      apiBaseUrl: 'http://127.0.0.1:18080',
      backendEnabled: true,
      apiClient: ShoppingApiClient(
        baseUrl: 'http://127.0.0.1:18080',
        httpClient: mockHttp,
        enableAutoAuth: false,
      ),
    );
    SessionViewSnapshot? latestView;

    await tester.pumpWidget(
      MaterialApp(
        home: FigmaResultsPage(
          remoteSessionId: 's-a3',
          remoteCandidates: [_demoCandidate('Fast1')],
          initialView: const SessionViewSnapshot(
            sessionId: 's-a3',
            revision: 12,
            cropId: 'crop-a',
            candidateSnapshotId: 'snap-3',
          ),
          initialDetailedProfileStatus: 'running',
          refinePollInterval: const Duration(milliseconds: 10),
          playInitialRevealAnimation: false,
          submitter: submitter,
          onRefineDecision: decisions.add,
          onViewChanged: (view) => latestView = view,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(
      decisions,
      contains(RefineAcceptanceDecision.discardCandidatesViewMismatch),
    );
    expect(latestView?.revision, 13);
    expect(latestView?.candidateSnapshotId, 'snap-4');
    expect(find.text('Shoe Tao4'), findsOneWidget);
    expect(find.text('≤ ¥200'), findsOneWidget);
  });

  testWidgets(
      'genuine empty refine clears candidates/cursor while preserving persisted cart',
      (WidgetTester tester) async {
    const cartSessionId = 's-empty-cart-test';
    final cartShoe = _demoCandidate('CartItem1', amount: 179);
    sessionShoppingCartStore.seedSession(cartSessionId, [cartShoe]);

    final mockHttp = MockClient((request) async {
      if (request.url.path == '/api/v1/sessions/$cartSessionId/candidates/refine') {
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-ref-empty',
            'data': {
              'view': {
                'sessionId': cartSessionId,
                'revision': 12,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-3r',
              },
              'refine': {'status': 'ready', 'candidateSnapshotId': 'snap-3r'},
            },
          }),
          200,
        );
      }
      if (request.url.path == '/api/v1/sessions/$cartSessionId/candidates') {
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-cand-empty',
            'data': {
              'view': {
                'sessionId': cartSessionId,
                'revision': 12,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-3r',
              },
              'candidateSnapshotId': 'snap-3r',
              'items': [],
              'cursor': null,
            },
          }),
          200,
        );
      }
      return http.Response(jsonEncode({'success': true, 'data': {}}), 200);
    });

    final submitter = RequirementSubmitter(
      apiBaseUrl: 'http://127.0.0.1:18080',
      backendEnabled: true,
      apiClient: ShoppingApiClient(
        baseUrl: 'http://127.0.0.1:18080',
        httpClient: mockHttp,
        enableAutoAuth: false,
      ),
    );

    await tester.pumpWidget(
      MaterialApp(
        home: FigmaResultsPage(
          remoteSessionId: cartSessionId,
          remoteCandidates: [_demoCandidate('FastShoe1')],
          initialView: const SessionViewSnapshot(
            sessionId: cartSessionId,
            revision: 12,
            cropId: 'crop-a',
            candidateSnapshotId: 'snap-3',
          ),
          initialDetailedProfileStatus: 'running',
          refinePollInterval: const Duration(milliseconds: 10),
          playInitialRevealAnimation: false,
          submitter: submitter,
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('精排后暂无匹配商品'), findsOneWidget);
    expect(find.text('Shoe FastShoe1'), findsNothing);
    // Cart must remain untouched
    expect(
      sessionShoppingCartStore.itemsFor(cartSessionId).map((e) => e.candidateItemId),
      contains('CartItem1'),
    );
  });

  testWidgets(
      'opened 2nd item is not silently swapped when refine arrives; user taps 查看更新结果',
      (WidgetTester tester) async {
    final refineGate = Completer<http.Response>();

    final mockHttp = MockClient((request) async {
      if (request.url.path == '/api/v1/sessions/s-detail/candidates/refine') {
        return refineGate.future;
      }
      if (request.url.path == '/api/v1/sessions/s-detail/candidates') {
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-cand-r',
            'data': {
              'view': {
                'sessionId': 's-detail',
                'revision': 12,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-3r',
              },
              'candidateSnapshotId': 'snap-3r',
              'items': [
                {'candidateItemId': 'RefinedTop1', 'title': 'Shoe RefinedTop1', 'amount': 189},
                {'candidateItemId': 'RefinedSecond', 'title': 'Shoe RefinedSecond', 'amount': 199},
              ],
            },
          }),
          200,
        );
      }
      return http.Response(jsonEncode({'success': true, 'data': {}}), 200);
    });

    final submitter = RequirementSubmitter(
      apiBaseUrl: 'http://127.0.0.1:18080',
      backendEnabled: true,
      apiClient: ShoppingApiClient(
        baseUrl: 'http://127.0.0.1:18080',
        httpClient: mockHttp,
        enableAutoAuth: false,
      ),
    );

    await tester.pumpWidget(
      MaterialApp(
        home: FigmaResultsPage(
          remoteSessionId: 's-detail',
          remoteCandidates: [
            _demoCandidate('OrigFirst', amount: 210),
            _demoCandidate('OrigSecond', amount: 199),
          ],
          initialView: const SessionViewSnapshot(
            sessionId: 's-detail',
            revision: 12,
            cropId: 'crop-a',
            candidateSnapshotId: 'snap-3',
          ),
          initialDetailedProfileStatus: 'running',
          refinePollInterval: const Duration(milliseconds: 10),
          playInitialRevealAnimation: false,
          submitter: submitter,
        ),
      ),
    );
    await tester.pumpAndSettle();

    // User opens the 2nd item (OrigSecond)
    await tester.tap(find.text('Shoe OrigSecond'));
    await tester.pump(const Duration(milliseconds: 300));

    // Refine arrives with a completely different 2nd item (RefinedSecond)
    refineGate.complete(
      http.Response(
        jsonEncode({
          'success': true,
          'requestId': 'req-ref-r',
          'data': {
            'view': {
              'sessionId': 's-detail',
              'revision': 12,
              'cropId': 'crop-a',
              'candidateSnapshotId': 'snap-3r',
            },
            'refine': {'status': 'ready', 'candidateSnapshotId': 'snap-3r'},
          },
        }),
        200,
      ),
    );
    await tester.pump(const Duration(milliseconds: 100));

    // Must keep OrigSecond open and show explicit "查看更新结果" button
    expect(find.byKey(const ValueKey('detail-pending-update-banner')), findsOneWidget);
    expect(find.text('查看更新结果'), findsOneWidget);
    expect(find.textContaining('OrigSecond'), findsWidgets);

    // User explicitly taps "查看更新结果" -> now shows refined list
    await tester.tap(find.byKey(const ValueKey('pending-updated-results-button')));
    await tester.pumpAndSettle();
    expect(find.text('Shoe RefinedTop1'), findsOneWidget);
    expect(find.text('Shoe RefinedSecond'), findsOneWidget);
  });
}
