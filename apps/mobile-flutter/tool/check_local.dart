import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:shopping_assistant_mobile/core/api/api_client.dart';
import 'package:shopping_assistant_mobile/main.dart';

// All HTTP responses are served by NestJS. Pause only the second GET so that a real
// turn can be inserted between the refinement POST and the candidate GET.
class PauseRead extends http.BaseClient {
  final inner = http.Client();
  Future<void> Function()? onNextList;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.host != '127.0.0.1') throw StateError('Loopback only');
    if (request.method == 'GET' && request.url.path.endsWith('/candidates')) {
      final action = onNextList;
      onNextList = null;
      if (action != null) await action();
    }
    return inner.send(request);
  }

  @override
  void close() => inner.close();
}

void main() {
  const url = String.fromEnvironment('LOCAL_A3_API');
  const mode = {'searchPipelineMode': 'light_tag_ann_fusion'};
  test(
      'Flutter + NestJS: 409, reload, new operation, replay without regression',
      () async {
    final wire = PauseRead();
    addTearDown(wire.close);
    final api = ShoppingApiClient(
        baseUrl: url, httpClient: wire, enableAutoAuth: false);
    final client = RequirementSubmitter(
        apiBaseUrl: url, backendEnabled: true, apiClient: api);
    const sid = 's-dart';
    final before = (await client.syncConsistentSession(sid))!.view!;
    expect(before.revision, 12);
    final id = generateOperationUuidV4();
    Future<TurnSubmitResponse> sendA() => api.submitTurn(
        sessionId: sid,
        operationId: id,
        message: '不要二手',
        expectedView: before,
        filters: mode);
    final a = await sendA();
    expect(a.turnIndex, 4);
    expect(a.view!.revision, 13);
    expect(a.effectiveFilter['platformsExclude'], contains('xianyu'));
    expect(a.candidates.items.map((i) => i.platformName),
        unorderedEquals(['taobao', 'tmall']));
    final b = generateOperationUuidV4();
    await expectLater(
        api.submitTurn(
            sessionId: sid,
            operationId: b,
            message: '预算不超过200元',
            expectedView: before,
            filters: mode),
        throwsA(isA<ShoppingApiException>()
            .having((e) => e.statusCode, 'status', 409)
            .having((e) => e.isStaleView, 'stale', true)
            .having((e) => e.currentView, 'currentView', a.view)));
    final synced = await client.syncConsistentSession(sid);
    expect(synced!.view, a.view);
    final after = await api.submitTurn(
        sessionId: sid,
        operationId: generateOperationUuidV4(),
        message: '预算不超过200元',
        expectedView: synced.view,
        filters: mode);
    expect(after.turnIndex, 5);
    expect(after.view!.revision, 14);
    expect(after.effectiveFilter['platformsExclude'], contains('xianyu'));
    expect(after.effectiveFilter['priceMax'].toString(), '200');
    expect(after.candidates.items.map((i) => i.platformName), ['taobao']);
    final idTao = after.candidates.items.single.candidateItemId;
    final handoff = await api.checkHandoff(idTao);
    expect(handoff['action'], 'confirm');
    expect(handoff['deliveredTotalFen'], 19400);
    expect(handoff['skuId'], '42');
    debugPrint('HANDOFF=${jsonEncode(handoff)}');
    final retry = await sendA();
    expect(retry.turnId, a.turnId);
    expect(retry.view, a.view);
    expect(retry.replayed, true);
    final guard = ClientRequestGuard(sessionId: sid, initialView: after.view);
    expect(
        guard.canAcceptTurnResponse(
            token: guard.snapshotToken(),
            mounted: true,
            responseView: retry.view,
            replayed: true),
        false);
    expect((await api.getSession(sid)).view, after.view);
    debugPrint(
        'A -> 409 STALE_VIEW -> reload -> B2 -> turn 5 rev 14 Taobao 189 -> replay A kept at rev 14');
  });
  test('Flutter + NestJS: refinement mismatched second read is discarded',
      () async {
    const sid = 's-race';
    final wire = PauseRead();
    addTearDown(wire.close);
    final api = ShoppingApiClient(
        baseUrl: url, httpClient: wire, enableAutoAuth: false);
    final client = RequirementSubmitter(
        apiBaseUrl: url, backendEnabled: true, apiClient: api);
    final initial = (await api.getSession(sid)).view!;
    final guard = ClientRequestGuard(sessionId: sid, initialView: initial);
    final token = guard.snapshotToken();
    bool intervened = false;
    wire.onNextList = () async {
      final fresh = (await api.getSession(sid)).view!;
      expect(fresh.revision, initial.revision);
      expect(fresh.candidateSnapshotId, isNot(initial.candidateSnapshotId));
      final turn = await api.submitTurn(
          sessionId: sid,
          message: '预算不超过200元',
          expectedView: fresh,
          operationId: generateOperationUuidV4(),
          filters: mode);
      expect(turn.view!.revision, 13);
      intervened = true;
    };
    final result = await client.refineCandidates(
        sessionId: sid,
        expectedView: initial,
        guard: guard,
        token: token,
        isMounted: () => true);
    expect(intervened, true);
    expect(result!.discardedDueToViewMismatch, true);
    expect(result.candidates, isEmpty);
    final synced = await client.syncConsistentSession(sid);
    expect(synced!.view!.revision, 13);
    expect(synced.candidates.length, 2);
    debugPrint(
        'S3r -> real turn -> S4: discarded stale pair; consistent revision 13, two candidates');
  });
  test('Seller recheck, invalidation, scope, timeout and ownership', () async {
    final wire = PauseRead();
    addTearDown(wire.close);
    final api = ShoppingApiClient(
        baseUrl: url, httpClient: wire, enableAutoAuth: false);
    for (final e in {
      'missing': 'review',
      'changed': 'blocked',
      'expired': 'review',
      'wrong': 'review',
      'error': 'review',
      'oos': 'blocked',
      'ship': 'review',
      'timeout': 'review'
    }.entries) {
      final timer = Stopwatch()..start();
      final result = await api.checkHandoff('q-${e.key}');
      debugPrint('BOUNDARY=${jsonEncode({
            ...result,
            'ms': timer.elapsedMicroseconds / 1000
          })}');
      expect(result['action'], e.value);
      expect(result['deliveredTotalFen'], isNull);
      if (e.key == 'timeout') expect(result['reason'], 'TIMEOUT');
    }
    await expectLater(
        api.checkHandoff('s-private_c_Tao'),
        throwsA(isA<ShoppingApiException>()
            .having((e) => e.statusCode, 'status', 401)));
    await expectLater(
        api.checkHandoff('missing-candidate'),
        throwsA(isA<ShoppingApiException>()
            .having((e) => e.statusCode, 'status', 404)));
    final simultaneous = await Future.wait(
        [api.checkHandoff('q-same'), api.checkHandoff('q-same')]);
    expect(simultaneous.every((q) => q['deliveredTotalFen'] == 19400), true);
  });
  test('Local HTTP timing, no device, image model or rendering', () async {
    final wire = PauseRead();
    addTearDown(wire.close);
    final api = ShoppingApiClient(
        baseUrl: url, httpClient: wire, enableAutoAuth: false);
    for (int i = 0; i < 33; i++) {
      final sid = 's-clock-$i';
      final view = (await api.getSession(sid)).view!;
      final t = Stopwatch()..start();
      final turn = await api.submitTurn(
          sessionId: sid,
          operationId: generateOperationUuidV4(),
          message: '不要二手',
          expectedView: view,
          filters: mode);
      final elapsed = t.elapsedMicroseconds;
      expect(turn.candidates.items.map((c) => c.platformName),
          unorderedEquals(['taobao', 'tmall']));
      final id = turn.candidates.items
          .singleWhere((c) => c.platformName == 'taobao')
          .candidateItemId;
      final t2 = Stopwatch()..start();
      final q = await api.checkHandoff(id);
      final elapsed2 = t2.elapsedMicroseconds;
      expect(q['action'], 'confirm');
      debugPrint('TIMING=${jsonEncode({
            'round': i,
            'warmup': i < 3,
            'turnMs': elapsed / 1000,
            'warmQuoteMs': elapsed2 / 1000
          })}');
    }
  });
}
