import 'dart:math';

/// Immutable session/snapshot identity exchanged over SID-A3 v1 HTTP boundaries.
///
/// Legacy servers omit `data.view`; in that case the client holds `null` and
/// degrades explicitly to local-generation protection without guessing revisions.
class SessionViewSnapshot {
  const SessionViewSnapshot({
    required this.sessionId,
    required this.revision,
    required this.cropId,
    required this.candidateSnapshotId,
  });

  final String sessionId;
  final int revision;
  final String? cropId;
  final String? candidateSnapshotId;

  static SessionViewSnapshot? tryFromJson(Object? value) {
    if (value is! Map) return null;
    final map = value.map((key, item) => MapEntry(key.toString(), item));
    final sessionId = map['sessionId']?.toString().trim() ?? '';
    final rawRevision = map['revision'];
    final revision = rawRevision is int
        ? rawRevision
        : rawRevision is num && rawRevision == rawRevision.toInt()
            ? rawRevision.toInt()
            : int.tryParse(rawRevision?.toString() ?? '');
    if (sessionId.isEmpty || revision == null || revision < 0) return null;
    final cropId = _nullableNonEmpty(map['cropId']);
    final candidateSnapshotId = _nullableNonEmpty(map['candidateSnapshotId']);
    return SessionViewSnapshot(
      sessionId: sessionId,
      revision: revision,
      cropId: cropId,
      candidateSnapshotId: candidateSnapshotId,
    );
  }

  /// Top-level optimistic-concurrency context sent on turns, profile edits,
  /// subject selections, and refine requests. Explicit `null` values are kept
  /// so the server can distinguish explicit `null` from omitted fields.
  Map<String, dynamic> toOperationContextJson() => <String, dynamic>{
        'expectedRevision': revision,
        'cropId': cropId,
        'sourceCandidateSnapshotId': candidateSnapshotId,
      };

  Map<String, dynamic> toJson() => <String, dynamic>{
        'sessionId': sessionId,
        'revision': revision,
        'cropId': cropId,
        'candidateSnapshotId': candidateSnapshotId,
      };

  /// Checks whether [other] belongs to the same session, revision, and crop
  /// (used when validating a refine response against its origin view `S`).
  bool matchesSessionRevisionCrop(SessionViewSnapshot other) {
    return sessionId == other.sessionId &&
        revision == other.revision &&
        cropId == other.cropId;
  }

  /// True when [incoming] would move an already-newer local revision backwards.
  bool isOlderRevisionThan(SessionViewSnapshot current) {
    return sessionId == current.sessionId && revision < current.revision;
  }

  @override
  bool operator ==(Object other) {
    return identical(this, other) ||
        (other is SessionViewSnapshot &&
            other.sessionId == sessionId &&
            other.revision == revision &&
            other.cropId == cropId &&
            other.candidateSnapshotId == candidateSnapshotId);
  }

  @override
  int get hashCode =>
      Object.hash(sessionId, revision, cropId, candidateSnapshotId);

  @override
  String toString() =>
      'SessionViewSnapshot(sessionId: $sessionId, revision: $revision, '
      'cropId: $cropId, candidateSnapshotId: $candidateSnapshotId)';

  static String? _nullableNonEmpty(Object? value) {
    if (value == null) return null;
    final text = value.toString().trim();
    return text.isEmpty ? null : text;
  }
}

/// Generates an RFC 4122 UUID v4 using [Random.secure()] by default.
String generateOperationUuidV4({Random? random}) {
  final rng = random ?? Random.secure();
  final bytes = List<int>.generate(16, (_) => rng.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant RFC 4122
  String hex(int value) => value.toRadixString(16).padLeft(2, '0');
  return '${hex(bytes[0])}${hex(bytes[1])}${hex(bytes[2])}${hex(bytes[3])}-'
      '${hex(bytes[4])}${hex(bytes[5])}-'
      '${hex(bytes[6])}${hex(bytes[7])}-'
      '${hex(bytes[8])}${hex(bytes[9])}-'
      '${hex(bytes[10])}${hex(bytes[11])}${hex(bytes[12])}'
      '${hex(bytes[13])}${hex(bytes[14])}${hex(bytes[15])}';
}

/// Immutable snapshot of a single user turn submission so network retries and
/// HTTP 503 `WRITE_BUSY` recoveries replay the exact same `operationId` and
/// request payload without mutating fields.
class FrozenTurnOperation {
  FrozenTurnOperation({
    required this.operationId,
    required this.sessionId,
    required this.message,
    required Map<String, dynamic> filters,
    required this.expectedView,
  }) : filters = Map<String, dynamic>.unmodifiable(_deepFreezeMap(filters));

  final String operationId;
  final String sessionId;
  final String message;
  final Map<String, dynamic> filters;
  final SessionViewSnapshot? expectedView;

  bool get usesProtocolV1 => expectedView != null;

  /// Returns a fresh serializable JSON map matching SID-A3 v1 when
  /// [expectedView] is present, or legacy payload when talking to an old server.
  Map<String, dynamic> toRequestBody() {
    final body = <String, dynamic>{
      'message': message,
      if (filters.isNotEmpty) 'filters': _cloneMap(filters),
    };
    final view = expectedView;
    if (view != null) {
      body['operationId'] = operationId;
      body.addAll(view.toOperationContextJson());
    }
    return body;
  }

  /// Whether a user click on the same unmodified draft may recover this frozen
  /// operation (same session, same trimmed text, same base view).
  bool matchesDraft({
    required String sessionId,
    required String message,
    required SessionViewSnapshot? currentView,
  }) {
    return this.sessionId == sessionId &&
        this.message == message &&
        expectedView == currentView;
  }

  static Map<String, dynamic> _deepFreezeMap(Map<String, dynamic> source) {
    final copy = <String, dynamic>{};
    source.forEach((key, value) {
      if (value is Map) {
        copy[key] = Map<String, dynamic>.unmodifiable(
          _deepFreezeMap(
            value.map((k, v) => MapEntry(k.toString(), v)),
          ),
        );
      } else if (value is List) {
        copy[key] = List<dynamic>.unmodifiable(List<dynamic>.from(value));
      } else {
        copy[key] = value;
      }
    });
    return copy;
  }

  static Map<String, dynamic> _cloneMap(Map<String, dynamic> source) {
    final copy = <String, dynamic>{};
    source.forEach((key, value) {
      if (value is Map) {
        copy[key] = _cloneMap(
          value.map((k, v) => MapEntry(k.toString(), v)),
        );
      } else if (value is List) {
        copy[key] = List<dynamic>.from(value);
      } else {
        copy[key] = value;
      }
    });
    return copy;
  }
}

/// Anchors an opened product detail view by its source candidate snapshot and
/// candidate item ID (never by grid index), so a newer ranking cannot silently
/// swap "the 2nd shoe" underneath the user.
class DetailSelectionAnchor {
  const DetailSelectionAnchor({
    required this.sessionId,
    required this.candidateItemId,
    required this.sourceSnapshotId,
  });

  final String sessionId;
  final String candidateItemId;
  final String? sourceSnapshotId;

  bool sameItem(String candidateItemId, String? snapshotId) {
    return this.candidateItemId == candidateItemId &&
        sourceSnapshotId == snapshotId;
  }
}

/// Reason why a refine response or candidate pair was accepted or rejected.
enum RefineAcceptanceDecision {
  accept,
  discardNotMounted,
  discardStaleGeneration,
  discardSessionMismatch,
  discardCropMismatch,
  discardOriginViewChanged,
  discardRefineViewMismatch,
  discardCandidatesViewMismatch,
  discardSnapshotIdMismatch,
  keepExistingPending,
  keepExistingFailed,
}

/// Captured snapshot of client context at the instant an async call starts.
class ClientRequestToken {
  const ClientRequestToken({
    required this.generation,
    required this.sessionId,
    required this.originView,
    required this.cropSignature,
  });

  final int generation;
  final String sessionId;
  final SessionViewSnapshot? originView;
  final String cropSignature;
}

/// Shared state guard used by both polling and manual refine paths as well as
/// turn/profile/crop updates to guarantee stale async responses never overwrite
/// newer UI state.
class ClientRequestGuard {
  ClientRequestGuard({
    required String sessionId,
    SessionViewSnapshot? initialView,
    String cropSignature = '',
  })  : _sessionId = sessionId,
        _currentView = initialView,
        _cropSignature = cropSignature;

  int _generation = 0;
  String _sessionId;
  SessionViewSnapshot? _currentView;
  String _cropSignature;

  int get generation => _generation;
  String get sessionId => _sessionId;
  SessionViewSnapshot? get currentView => _currentView;
  String get cropSignature => _cropSignature;
  bool get hasProtocolView => _currentView != null;

  /// Advances local generation and invalidates all earlier in-flight callbacks.
  ClientRequestToken beginAction({
    String? nextSessionId,
    String? nextCropSignature,
  }) {
    _generation += 1;
    if (nextSessionId != null && nextSessionId.isNotEmpty) {
      if (nextSessionId != _sessionId) {
        _currentView = null;
      }
      _sessionId = nextSessionId;
    }
    if (nextCropSignature != null) {
      _cropSignature = nextCropSignature;
    }
    return snapshotToken();
  }

  /// Captures the current generation/view without invalidating existing work
  /// (used for read-only background polling bound to the current view `S`).
  ClientRequestToken snapshotToken() {
    return ClientRequestToken(
      generation: _generation,
      sessionId: _sessionId,
      originView: _currentView,
      cropSignature: _cropSignature,
    );
  }

  /// Updates the authoritative view only if [nextView] does not move the same
  /// session's revision backwards. Returns `true` when accepted.
  bool acceptView(
    SessionViewSnapshot? nextView, {
    String? sessionId,
    String? cropSignature,
    bool allowSameSessionReset = false,
  }) {
    if (sessionId != null && sessionId.isNotEmpty && sessionId != _sessionId) {
      _sessionId = sessionId;
      _currentView = nextView;
      if (cropSignature != null) _cropSignature = cropSignature;
      return true;
    }
    if (nextView == null) {
      if (cropSignature != null) _cropSignature = cropSignature;
      return true;
    }
    final current = _currentView;
    if (!allowSameSessionReset &&
        current != null &&
        nextView.isOlderRevisionThan(current)) {
      return false;
    }
    _sessionId = nextView.sessionId;
    _currentView = nextView;
    if (cropSignature != null) _cropSignature = cropSignature;
    return true;
  }

  /// Verifies after every `await` that the screen is still mounted and on the
  /// exact same generation, session, crop, and origin view `S`.
  RefineAcceptanceDecision checkTokenStillValid({
    required ClientRequestToken token,
    required bool mounted,
  }) {
    if (!mounted) return RefineAcceptanceDecision.discardNotMounted;
    if (token.generation != _generation) {
      return RefineAcceptanceDecision.discardStaleGeneration;
    }
    if (token.sessionId != _sessionId) {
      return RefineAcceptanceDecision.discardSessionMismatch;
    }
    if (token.cropSignature != _cropSignature) {
      return RefineAcceptanceDecision.discardCropMismatch;
    }
    if (token.originView != _currentView) {
      return RefineAcceptanceDecision.discardOriginViewChanged;
    }
    return RefineAcceptanceDecision.accept;
  }

  /// Validates the two-step refine sequence (`POST /candidates/refine` ->
  /// `GET /candidates`) against SID-A3 v1 rules:
  /// 1. `refineView` must preserve sessionId, revision, cropId from origin `S`.
  /// 2. `candidatesView` must exactly equal `refineView` (blocks `S3r -> S4` race).
  /// 3. `candidatesSnapshotId` must equal `refineSnapshotId`.
  RefineAcceptanceDecision validateRefinePair({
    required ClientRequestToken token,
    required bool mounted,
    required String refineStatus,
    required SessionViewSnapshot? refineView,
    required String? refineSnapshotId,
    required SessionViewSnapshot? candidatesView,
    required String? candidatesSnapshotId,
  }) {
    final tokenCheck = checkTokenStillValid(token: token, mounted: mounted);
    if (tokenCheck != RefineAcceptanceDecision.accept) return tokenCheck;
    if (refineStatus == 'tag_pending') {
      return RefineAcceptanceDecision.keepExistingPending;
    }
    if (refineStatus == 'tag_failed') {
      return RefineAcceptanceDecision.keepExistingFailed;
    }

    final origin = token.originView;
    if (origin != null) {
      if (refineView == null || !refineView.matchesSessionRevisionCrop(origin)) {
        return RefineAcceptanceDecision.discardRefineViewMismatch;
      }
      if (refineSnapshotId != null &&
          refineSnapshotId.isNotEmpty &&
          refineView.candidateSnapshotId != refineSnapshotId) {
        return RefineAcceptanceDecision.discardSnapshotIdMismatch;
      }
      if (candidatesView == null || candidatesView != refineView) {
        return RefineAcceptanceDecision.discardCandidatesViewMismatch;
      }
      if (refineSnapshotId != null &&
          refineSnapshotId.isNotEmpty &&
          candidatesSnapshotId != refineSnapshotId) {
        return RefineAcceptanceDecision.discardSnapshotIdMismatch;
      }
    } else if (refineView != null &&
        candidatesView != null &&
        candidatesView != refineView) {
      return RefineAcceptanceDecision.discardCandidatesViewMismatch;
    }

    return RefineAcceptanceDecision.accept;
  }

  /// Validates that a turn response is still current and not an older replayed
  /// revision (`retryAfterB2` must never roll rev 14 back to rev 13).
  bool canAcceptTurnResponse({
    required ClientRequestToken token,
    required bool mounted,
    required SessionViewSnapshot? responseView,
    required bool replayed,
  }) {
    if (!mounted) return false;
    if (token.sessionId != _sessionId) return false;
    final current = _currentView;
    if (responseView != null &&
        current != null &&
        responseView.isOlderRevisionThan(current)) {
      return false;
    }
    if (replayed &&
        responseView != null &&
        current != null &&
        responseView.revision <= current.revision &&
        responseView.candidateSnapshotId != current.candidateSnapshotId) {
      return false;
    }
    return token.generation == _generation;
  }
}

/// Optional local client-side timing telemetry for C2 evaluation.
/// Uses an injectable monotonic millisecond clock so unit/widget tests can drive
/// deterministic schedules without conflating virtual clocks with real device P95.
class ClientTimingRecord {
  const ClientTimingRecord({
    required this.stage,
    required this.elapsedMs,
    required this.sessionId,
    this.snapshotId,
    this.extra = const <String, Object?>{},
  });

  final String stage;
  final int elapsedMs;
  final String sessionId;
  final String? snapshotId;
  final Map<String, Object?> extra;

  Map<String, Object?> toJson() => <String, Object?>{
        'stage': stage,
        'elapsedMs': elapsedMs,
        'sessionId': sessionId,
        'snapshotId': snapshotId,
        if (extra.isNotEmpty) 'extra': extra,
      };
}

class ClientTimingTracker {
  ClientTimingTracker({int Function()? nowMs})
      : _nowMs = nowMs ?? _defaultMonotonicMs;

  final int Function() _nowMs;
  final Map<String, int> _marks = <String, int>{};
  final List<ClientTimingRecord> _records = <ClientTimingRecord>[];

  static final Stopwatch _stopwatch = Stopwatch()..start();
  static int _defaultMonotonicMs() => _stopwatch.elapsedMilliseconds;

  List<ClientTimingRecord> get records => List.unmodifiable(_records);

  void mark(String key) {
    _marks[key] = _nowMs();
  }

  ClientTimingRecord? recordSince({
    required String startKey,
    required String stage,
    required String sessionId,
    String? snapshotId,
    Map<String, Object?> extra = const <String, Object?>{},
  }) {
    final start = _marks[startKey];
    if (start == null) return null;
    final elapsed = max(0, _nowMs() - start);
    final record = ClientTimingRecord(
      stage: stage,
      elapsedMs: elapsed,
      sessionId: sessionId,
      snapshotId: snapshotId,
      extra: extra,
    );
    _records.add(record);
    return record;
  }

  void clear() {
    _marks.clear();
    _records.clear();
  }
}
