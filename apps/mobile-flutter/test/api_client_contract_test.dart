import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shopping_assistant_mobile/core/api/api_client.dart';
import 'package:shopping_assistant_mobile/main.dart';

Map<String, dynamic> _loadExamplesFixture() {
  final file = File('test/fixtures/examples.json');
  return jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
}

void main() {
  final examples = _loadExamplesFixture();
  final turns = examples['turns'] as Map<String, dynamic>;
  final refinement = examples['refinement'] as Map<String, dynamic>;

  group('SAD-A3 v1 HTTP contract over loopback HttpServer', () {
    late HttpServer server;
    late List<Map<String, dynamic>> capturedRequests;
    late FutureOr<void> Function(HttpRequest request, Map<String, dynamic> body)
        handler;

    setUp(() async {
      capturedRequests = <Map<String, dynamic>>[];
      handler = (request, _) async {
        request.response
          ..statusCode = HttpStatus.notFound
          ..headers.contentType = ContentType.json
          ..write(jsonEncode({'success': false, 'error': {'code': 'NOT_FOUND'}}));
        await request.response.close();
      };
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      unawaited(
        server.forEach((HttpRequest request) async {
          final rawBody = await utf8.decoder.bind(request).join();
          final parsedBody = rawBody.isEmpty
              ? <String, dynamic>{}
              : jsonDecode(rawBody) as Map<String, dynamic>;
          capturedRequests.add({
            'method': request.method,
            'path': request.uri.path,
            'body': parsedBody,
          });
          await handler(request, parsedBody);
        }),
      );
    });

    tearDown(() async {
      await server.close(force: true);
    });

    ShoppingApiClient buildClient() {
      return ShoppingApiClient(
        baseUrl: 'http://${server.address.host}:${server.port}',
        enableAutoAuth: false,
      );
    }

    test('decodes turns A, B (STALE_VIEW), B2, retryAfterB2, changedPayload, busy, partial', () async {
      final baseView = SessionViewSnapshot.tryFromJson(turns['baseView'])!;
      final client = buildClient();

      // 1. A succeeds on rev 12 -> rev 13
      handler = (req, body) async {
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode((turns['A'] as Map<String, dynamic>)['response']));
        await req.response.close();
      };
      final aReq = (turns['A'] as Map<String, dynamic>)['request'] as Map<String, dynamic>;
      final aResp = await client.submitTurn(
        sessionId: 's-a3',
        message: aReq['message'] as String,
        filters: Map<String, dynamic>.from(aReq['filters'] as Map),
        operationId: aReq['operationId'] as String,
        expectedView: baseView,
      );
      expect(capturedRequests.last['path'], '/api/v1/sessions/s-a3/turns');
      expect(capturedRequests.last['body'], aReq);
      expect(aResp.view, const SessionViewSnapshot(
        sessionId: 's-a3',
        revision: 13,
        cropId: 'crop-a',
        candidateSnapshotId: 'snap-4',
      ));
      expect(aResp.operationId, '41010a10-502f-48a3-acd1-2f4ceaa42101');
      expect(aResp.replayed, isFalse);
      expect(aResp.turnIndex, 4);
      expect(aResp.turnId, 'turn-4');
      expect(aResp.effectiveFilter['platformsExclude'], ['xianyu']);
      expect(aResp.candidates.items.map((e) => e.candidateItemId).toList(), ['Tao4', 'Mall4']);

      // 2. B fails with HTTP 409 STALE_VIEW and structured currentView
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.conflict
          ..headers.contentType = ContentType.json
          ..write(jsonEncode((turns['B'] as Map<String, dynamic>)['response']));
        await req.response.close();
      };
      final bReq = (turns['B'] as Map<String, dynamic>)['request'] as Map<String, dynamic>;
      await expectLater(
        () => client.submitTurn(
          sessionId: 's-a3',
          message: bReq['message'] as String,
          filters: Map<String, dynamic>.from(bReq['filters'] as Map),
          operationId: bReq['operationId'] as String,
          expectedView: baseView,
        ),
        throwsA(
          isA<ShoppingApiException>()
              .having((e) => e.statusCode, 'statusCode', 409)
              .having((e) => e.code, 'code', 'STALE_VIEW')
              .having((e) => e.isStaleView, 'isStaleView', isTrue)
              .having((e) => e.currentView, 'currentView', aResp.view),
        ),
      );

      // 3. B2 succeeds on fresh view rev 13 -> rev 14
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode((turns['B2'] as Map<String, dynamic>)['response']));
        await req.response.close();
      };
      final b2Req = (turns['B2'] as Map<String, dynamic>)['request'] as Map<String, dynamic>;
      final b2Resp = await client.submitTurn(
        sessionId: 's-a3',
        message: b2Req['message'] as String,
        filters: Map<String, dynamic>.from(b2Req['filters'] as Map),
        operationId: b2Req['operationId'] as String,
        expectedView: aResp.view,
      );
      expect(b2Resp.view?.revision, 14);
      expect(b2Resp.view?.candidateSnapshotId, 'snap-5');
      expect(b2Resp.effectiveFilter['priceMax'], '200');
      expect(b2Resp.effectiveFilter['platformsExclude'], ['xianyu']);
      expect(b2Resp.candidates.items.map((e) => e.candidateItemId).toList(), ['Tao5']);

      // 4. retryAfterB2 returns replayed rev 13 -> guard refuses rollback from rev 14
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode((turns['retryAfterB2'] as Map<String, dynamic>)['response']));
        await req.response.close();
      };
      final replayResp = await client.submitTurn(
        sessionId: 's-a3',
        message: aReq['message'] as String,
        filters: Map<String, dynamic>.from(aReq['filters'] as Map),
        operationId: aReq['operationId'] as String,
        expectedView: baseView,
      );
      expect(replayResp.replayed, isTrue);
      expect(replayResp.view?.revision, 13);
      final guard = ClientRequestGuard(sessionId: 's-a3', initialView: b2Resp.view);
      final token = guard.snapshotToken();
      expect(
        guard.canAcceptTurnResponse(
          token: token,
          mounted: true,
          responseView: replayResp.view,
          replayed: replayResp.replayed,
        ),
        isFalse,
      );
      expect(
        guard.currentView,
        SessionViewSnapshot.tryFromJson(
          (turns['retryAfterB2'] as Map<String, dynamic>)['keepDisplayedView'],
        ),
      );

      // 5. changedPayload -> HTTP 409 OPERATION_ID_REUSED
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.conflict
          ..headers.contentType = ContentType.json
          ..write(jsonEncode((turns['changedPayload'] as Map<String, dynamic>)['response']));
        await req.response.close();
      };
      await expectLater(
        () => client.submitTurn(
          sessionId: 's-a3',
          message: '只看天猫',
          filters: const {'searchPipelineMode': 'light_tag_ann_fusion'},
          operationId: aReq['operationId'] as String,
          expectedView: baseView,
        ),
        throwsA(
          isA<ShoppingApiException>()
              .having((e) => e.statusCode, 'statusCode', 409)
              .having((e) => e.isOperationIdReused, 'isOperationIdReused', isTrue),
        ),
      );

      // 6. busyOnCleanBase -> HTTP 503 WRITE_BUSY
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.serviceUnavailable
          ..headers.contentType = ContentType.json
          ..write(jsonEncode((turns['busyOnCleanBase'] as Map<String, dynamic>)['response']));
        await req.response.close();
      };
      await expectLater(
        () => client.submitTurn(
          sessionId: 's-a3',
          message: '不要二手',
          filters: const {'searchPipelineMode': 'light_tag_ann_fusion'},
          operationId: aReq['operationId'] as String,
          expectedView: baseView,
        ),
        throwsA(
          isA<ShoppingApiException>()
              .having((e) => e.statusCode, 'statusCode', 503)
              .having((e) => e.isWriteBusy, 'isWriteBusy', isTrue),
        ),
      );

      // 7. partial -> HTTP 400 INVALID_OPERATION_CONTEXT
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.badRequest
          ..headers.contentType = ContentType.json
          ..write(jsonEncode((turns['partial'] as Map<String, dynamic>)['response']));
        await req.response.close();
      };
      await expectLater(
        () => client.submitTurn(
          sessionId: 's-a3',
          message: '不要二手',
        ),
        throwsA(
          isA<ShoppingApiException>()
              .having((e) => e.statusCode, 'statusCode', 400)
              .having((e) => e.isInvalidOperationContext, 'isInvalidOperationContext', isTrue),
        ),
      );
    });

    test('refineCandidates handles pending, failed, sameViewEmptyList, and S3r->S4 mismatch discard', () async {
      final baseView = SessionViewSnapshot.tryFromJson(refinement['baseView'])!;
      final submitter = RequirementSubmitter(
        apiBaseUrl: 'http://${server.address.host}:${server.port}',
        backendEnabled: true,
        apiClient: buildClient(),
      );

      // pending
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode(refinement['pending']));
        await req.response.close();
      };
      final pendingRes = await submitter.refineCandidates(
        sessionId: 's-a3',
        expectedView: baseView,
      );
      expect(pendingRes?.isPending, isTrue);
      expect(capturedRequests.last['body'], refinement['request']);

      // failed
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode(refinement['failed']));
        await req.response.close();
      };
      final failedRes = await submitter.refineCandidates(
        sessionId: 's-a3',
        expectedView: baseView,
      );
      expect(failedRes?.isFailed, isTrue);

      // ready + sameViewEmptyList (accepted genuine empty list)
      handler = (req, _) async {
        final payload = req.uri.path.endsWith('/refine')
            ? refinement['ready']
            : refinement['sameViewEmptyList'];
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode(payload));
        await req.response.close();
      };
      final emptyRes = await submitter.refineCandidates(
        sessionId: 's-a3',
        expectedView: baseView,
      );
      expect(emptyRes?.isReady, isTrue);
      expect(emptyRes?.isAccepted, isTrue);
      expect(emptyRes?.candidates, isEmpty);
      expect(emptyRes?.nextCursor, isNull);
      expect(emptyRes?.hasMore, isFalse);
      expect(emptyRes?.view?.candidateSnapshotId, 'snap-3r');

      // ready (S3r) + GET /candidates returns S4 -> MUST discard mismatch!
      handler = (req, _) async {
        final payload = req.uri.path.endsWith('/refine')
            ? refinement['ready']
            : refinement['newerViewDiscard'];
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode(payload));
        await req.response.close();
      };
      final guard = ClientRequestGuard(sessionId: 's-a3', initialView: baseView);
      final token = guard.snapshotToken();
      final mismatchedRes = await submitter.refineCandidates(
        sessionId: 's-a3',
        expectedView: baseView,
        guard: guard,
        token: token,
        isMounted: () => true,
      );
      expect(mismatchedRes, isNotNull);
      expect(mismatchedRes!.discardedDueToViewMismatch, isTrue);
      expect(
        mismatchedRes.acceptanceDecision,
        RefineAcceptanceDecision.discardCandidatesViewMismatch,
      );
      expect(mismatchedRes.candidates, isEmpty);
    });

    test('updateSubjectSelection preserves response view and passes top-level context', () async {
      final baseView = SessionViewSnapshot.tryFromJson(turns['baseView'])!;
      const newView = SessionViewSnapshot(
        sessionId: 's-a3',
        revision: 13,
        cropId: 'crop-b',
        candidateSnapshotId: 'snap-crop-b',
      );
      handler = (req, _) async {
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode({
            'success': true,
            'requestId': 'req-crop',
            'data': {
              'view': newView.toJson(),
              'session': {'sessionId': 's-a3'},
              'subjectSelection': {
                'preprocessSnapshotId': 'crop-b',
                'candidateSnapshotId': 'snap-crop-b',
              },
              'productProfile': {'category': 'shoe', 'brand': 'Nike'},
            },
            'error': null,
          }));
        await req.response.close();
      };
      final client = buildClient();
      final resp = await client.updateSubjectSelection(
        sessionId: 's-a3',
        left: 0.1,
        top: 0.2,
        width: 0.5,
        height: 0.6,
        expectedView: baseView,
      );
      expect(resp.view, newView);
      expect(resp.preprocessSnapshotId, 'crop-b');
      expect(resp.candidateSnapshotId, 'snap-crop-b');
      expect(capturedRequests.last['body']['expectedRevision'], 12);
      expect(capturedRequests.last['body']['cropId'], 'crop-a');
      expect(capturedRequests.last['body']['sourceCandidateSnapshotId'], 'snap-3');
    });

    test('degrades cleanly when legacy server omits data.view', () async {
      final mockHttp = MockClient((request) async {
        final body = request.body.isEmpty
            ? <String, dynamic>{}
            : jsonDecode(request.body) as Map<String, dynamic>;
        if (request.url.path.endsWith('/turns')) {
          expect(body.containsKey('operationId'), isFalse);
          expect(body.containsKey('expectedRevision'), isFalse);
          expect(body.containsKey('cropId'), isFalse);
          expect(body.containsKey('sourceCandidateSnapshotId'), isFalse);
          return http.Response(
            jsonEncode({
              'success': true,
              'requestId': 'legacy-1',
              'data': {
                'assistantMessage': '已更新筛选条件。',
                'turn': {
                  'turnId': 'turn-1',
                  'turnIndex': 1,
                  'parsedFilter': {'intent': 'refine_filter'},
                },
                'conversationState': {'stateChangingTurn': true},
                'candidates': {
                  'candidateSnapshotId': 'legacy-snap-1',
                  'items': [
                    {'candidateItemId': 'LegacyShoe1', 'title': 'Legacy Shoe'},
                  ],
                },
              },
            }),
            200,
            headers: {'content-type': 'application/json; charset=utf-8'},
          );
        }
        return http.Response(jsonEncode({'success': true, 'data': {}}), 200);
      });

      final client = ShoppingApiClient(
        baseUrl: 'http://127.0.0.1:18080',
        httpClient: mockHttp,
        enableAutoAuth: false,
      );
      final submitter = RequirementSubmitter(
        apiBaseUrl: 'http://127.0.0.1:18080',
        backendEnabled: true,
        apiClient: client,
      );
      final page = await submitter.submitSessionTurnPage(
        sessionId: 'legacy-sess',
        text: '不要二手',
        expectedView: null,
      );
      expect(page, isNotNull);
      expect(page!.view, isNull);
      expect(page.candidates.map((c) => c.candidateItemId).toList(), ['LegacyShoe1']);
    });
  });
}
