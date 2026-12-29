import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shopping_assistant_mobile/core/api/api_client.dart';
import 'package:shopping_assistant_mobile/main.dart';

void main() {
  group('Operation ID, FrozenTurnOperation and in-flight deduplication', () {
    test('generates RFC 4122 UUID v4 and keeps explicit nulls in context', () {
      final uuidRegex = RegExp(
        r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
      );
      final id1 = generateOperationUuidV4();
      final id2 = generateOperationUuidV4();
      expect(uuidRegex.hasMatch(id1), isTrue);
      expect(uuidRegex.hasMatch(id2), isTrue);
      expect(id1, isNot(id2));

      const textOnlyView = SessionViewSnapshot(
        sessionId: 's-text',
        revision: 0,
        cropId: null,
        candidateSnapshotId: null,
      );
      final op = FrozenTurnOperation(
        operationId: id1,
        sessionId: 's-text',
        message: '不要二手',
        filters: {'searchPipelineMode': 'light_tag_ann_fusion'},
        expectedView: textOnlyView,
      );
      final body = op.toRequestBody();
      expect(body['operationId'], id1);
      expect(body['expectedRevision'], 0);
      expect(body.containsKey('cropId'), isTrue);
      expect(body['cropId'], isNull);
      expect(body.containsKey('sourceCandidateSnapshotId'), isTrue);
      expect(body['sourceCandidateSnapshotId'], isNull);
    });

    test('reuses same in-flight Future for same operationId but allows identical text as new click later', () async {
      final sentOperationIds = <String>[];
      final firstCompleter = Completer<http.Response>();
      final firstRequestSent = Completer<void>();
      var callCount = 0;

      final mockHttp = MockClient((request) async {
        callCount += 1;
        final body = jsonDecode(request.body) as Map<String, dynamic>;
        sentOperationIds.add(body['operationId'] as String);
        if (callCount == 1) {
          firstRequestSent.complete();
          return firstCompleter.future;
        }
        return http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-2',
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
              'effectiveFilter': {'platformsExclude': ['xianyu']},
              'candidates': {
                'candidateSnapshotId': 'snap-5',
                'items': [
                  {'candidateItemId': 'Tao5'},
                ],
              },
            },
          }),
          200,
        );
      });

      final submitter = RequirementSubmitter(
        apiBaseUrl: 'http://127.0.0.1:18080',
        backendEnabled: true,
        apiClient: ShoppingApiClient(
          baseUrl: 'http://127.0.0.1:18080',
          httpClient: mockHttp,
          enableAutoAuth: false,
        ),
        operationIdRandom: Random(42),
      );

      const baseView = SessionViewSnapshot(
        sessionId: 's-a3',
        revision: 12,
        cropId: 'crop-a',
        candidateSnapshotId: 'snap-3',
      );
      final frozen = submitter.freezeTurnOperation(
        sessionId: 's-a3',
        message: '不要二手',
        expectedView: baseView,
      );

      final f1 = submitter.submitSessionTurnPage(
        sessionId: 's-a3',
        text: '不要二手',
        frozenOperation: frozen,
      );
      final f2 = submitter.submitSessionTurnPage(
        sessionId: 's-a3',
        text: '不要二手',
        frozenOperation: frozen,
      );
      expect(identical(f1, f2), isTrue);
      await firstRequestSent.future.timeout(const Duration(seconds: 3));
      expect(callCount, 1);

      firstCompleter.complete(
        http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-1',
            'data': {
              'view': {
                'sessionId': 's-a3',
                'revision': 13,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-4',
              },
              'operationId': frozen.operationId,
              'replayed': false,
              'turn': {'turnIndex': 4, 'turnId': 'turn-4'},
              'effectiveFilter': {'platformsExclude': ['xianyu']},
              'candidates': {
                'candidateSnapshotId': 'snap-4',
                'items': [
                  {'candidateItemId': 'Tao4'},
                ],
              },
            },
          }),
          200,
        ),
      );
      final r1 = await f1;
      expect(r1?.view?.revision, 13);

      // Sending the exact same message text again after completion uses a NEW operationId
      final r2 = await submitter.submitSessionTurnPage(
        sessionId: 's-a3',
        text: '不要二手',
        expectedView: r1!.view,
      );
      expect(callCount, 2);
      expect(sentOperationIds[0], isNot(sentOperationIds[1]));
      expect(r2?.view?.revision, 14);
    });
  });

  group('ClientRequestGuard race conditions & controllable Completer ordering', () {
    test('discards S3r->S4 race when user adds budget between POST /refine and GET /candidates', () async {
      final refineCompleter = Completer<http.Response>();
      final candidatesCompleter = Completer<http.Response>();

      final mockHttp = MockClient((request) async {
        if (request.url.path.endsWith('/candidates/refine')) {
          return refineCompleter.future;
        }
        if (request.url.path.endsWith('/candidates')) {
          return candidatesCompleter.future;
        }
        throw StateError('Unexpected path: ${request.url.path}');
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

      const s3 = SessionViewSnapshot(
        sessionId: 's-a3',
        revision: 12,
        cropId: 'crop-a',
        candidateSnapshotId: 'snap-3',
      );
      final guard = ClientRequestGuard(
        sessionId: 's-a3',
        initialView: s3,
        cropSignature: 'crop-a',
      );
      final refineToken = guard.snapshotToken();

      final pendingRefine = submitter.refineCandidates(
        sessionId: 's-a3',
        expectedView: s3,
        guard: guard,
        token: refineToken,
        isMounted: () => true,
      );

      // Step 1: POST /refine returns ready with S3r (rev 12, snap-3r)
      refineCompleter.complete(
        http.Response(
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
              'refine': {
                'status': 'ready',
                'candidateSnapshotId': 'snap-3r',
              },
              'productProfile': {'category': 'shoe', 'brand': 'Adidas'},
            },
          }),
          200,
        ),
      );

      // Step 2: Before GET /candidates finishes, backend has moved to S4 (rev 13, snap-4)
      candidatesCompleter.complete(
        http.Response(
          jsonEncode({
            'success': true,
            'requestId': 'req-cand',
            'data': {
              'view': {
                'sessionId': 's-a3',
                'revision': 13,
                'cropId': 'crop-a',
                'candidateSnapshotId': 'snap-4',
              },
              'candidateSnapshotId': 'snap-4',
              'items': [
                {'candidateItemId': 'Tao4'},
                {'candidateItemId': 'Mall4'},
              ],
            },
          }),
          200,
        ),
      );

      final result = await pendingRefine;
      expect(result, isNotNull);
      expect(result!.isAccepted, isFalse);
      expect(result.discardedDueToViewMismatch, isTrue);
      expect(
        result.acceptanceDecision,
        RefineAcceptanceDecision.discardCandidatesViewMismatch,
      );
    });

    test('invalidates in-flight refine on crop change, profile edit, session switch, or unmount', () {
      const s3 = SessionViewSnapshot(
        sessionId: 's-a3',
        revision: 12,
        cropId: 'crop-a',
        candidateSnapshotId: 'snap-3',
      );
      final guard = ClientRequestGuard(
        sessionId: 's-a3',
        initialView: s3,
        cropSignature: '0.25,0.25,0.50,0.50',
      );
      final token = guard.snapshotToken();

      // Unmounted immediately rejects
      expect(
        guard.checkTokenStillValid(token: token, mounted: false),
        RefineAcceptanceDecision.discardNotMounted,
      );

      // Crop change advances generation and updates cropSignature
      guard.beginAction(nextCropSignature: '0.10,0.10,0.40,0.40');
      expect(
        guard.checkTokenStillValid(token: token, mounted: true),
        RefineAcceptanceDecision.discardStaleGeneration,
      );

      // Session switch clears old view and invalidates old token
      final token2 = guard.snapshotToken();
      guard.beginAction(nextSessionId: 's-other');
      expect(
        guard.checkTokenStillValid(token: token2, mounted: true),
        RefineAcceptanceDecision.discardStaleGeneration,
      );
      expect(guard.currentView, isNull);
    });

    test('ClientTimingTracker records deterministic monotonic milestones', () {
      var fakeNow = 1000;
      final tracker = ClientTimingTracker(nowMs: () => fakeNow);

      tracker.mark('image_submit');
      fakeNow = 6000;
      final firstScreen = tracker.recordSince(
        startKey: 'image_submit',
        stage: 'submit_to_first_actionable',
        sessionId: 's-c2',
        snapshotId: 'snap-fast',
      );
      expect(firstScreen?.elapsedMs, 5000);

      tracker.mark('first_display');
      fakeNow = 44000;
      final refined = tracker.recordSince(
        startKey: 'first_display',
        stage: 'first_display_to_refined',
        sessionId: 's-c2',
        snapshotId: 'snap-refined',
      );
      expect(refined?.elapsedMs, 38000);
      expect(tracker.records, hasLength(2));
    });
  });
}
