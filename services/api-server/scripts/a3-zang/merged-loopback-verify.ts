/**
 * Post-merge loopback integration check for SID-A3 v1 HTTP contract.
 *
 * Strictly connects ONLY to an explicitly provided loopback base URL
 * (`127.0.0.1` or `localhost`). Never starts or copies Fang's production backend,
 * and never talks to external hosts.
 *
 * Usage (after merging Zang + Fang into a clean local copy and starting Fang's API):
 *   npx --workspace services/api-server ts-node scripts/a3-zang/merged-loopback-verify.ts \
 *     --base-url http://127.0.0.1:3000 --token <optional-bearer-jwt> --session-id <session-id>
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

function assertLoopbackUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(
      `Refusing non-loopback target host "${host}". Provide http://127.0.0.1:<port> or http://localhost:<port>.`,
    );
  }
  return parsed;
}

async function httpJson(
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: unknown },
) {
  const res = await fetch(url, {
    method: init.method,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const baseUrlRaw = getArg('--base-url');
  const sessionId = getArg('--session-id');
  const token = getArg('--token');

  if (!baseUrlRaw) {
    console.error(
      'Usage: ts-node scripts/a3-zang/merged-loopback-verify.ts --base-url http://127.0.0.1:<port> [--session-id <id>] [--token <jwt>]',
    );
    process.exit(2);
  }

  const baseUrl = assertLoopbackUrl(baseUrlRaw);
  const base = baseUrl.toString().replace(/\/$/, '');
  const authHeaders: Record<string, string> = token
    ? { Authorization: `Bearer ${token}` }
    : {};

  // Load local contract copy (does not depend on paths outside code/)
  const examplesPath = path.resolve(
    __dirname,
    '../../test/a3-zang/fixtures/examples.json',
  );
  const examples = JSON.parse(fs.readFileSync(examplesPath, 'utf8')) as Record<
    string,
    unknown
  >;

  const health = await httpJson(`${base}/api/v1/health`, { method: 'GET' });
  const results: Array<{ check: string; status: string; detail: unknown }> = [
    {
      check: 'health',
      status: health.status === 200 ? 'pass' : 'fail',
      detail: { http: health.status, data: health.json.data },
    },
  ];

  if (!sessionId) {
    console.log(
      JSON.stringify(
        {
          contractVersion: examples.version,
          target: base,
          results,
          nextStep:
            'Pass --session-id <id> (and --token <jwt> if auth enabled) against the merged Fang+Zang backend to run live SID-A3 v1 view/STALE_VIEW/replay/refine checks.',
        },
        null,
        2,
      ),
    );
    return;
  }

  // 1. Consistent GET /sessions/:id and GET /sessions/:id/candidates view check
  const sessResp = await httpJson(`${base}/api/v1/sessions/${sessionId}`, {
    method: 'GET',
    headers: authHeaders,
  });
  const candResp = await httpJson(
    `${base}/api/v1/sessions/${sessionId}/candidates`,
    { method: 'GET', headers: authHeaders },
  );
  const sessView = (sessResp.json.data as Record<string, unknown> | undefined)
    ?.view as Record<string, unknown> | undefined;
  const candView = (candResp.json.data as Record<string, unknown> | undefined)
    ?.view as Record<string, unknown> | undefined;

  results.push({
    check: 'consistent_session_and_candidates_view',
    status:
      sessResp.status === 200 &&
      candResp.status === 200 &&
      sessView &&
      candView &&
      JSON.stringify(sessView) === JSON.stringify(candView)
        ? 'pass'
        : 'fail',
    detail: { sessView, candView },
  });

  if (!sessView) {
    console.log(JSON.stringify({ target: base, results }, null, 2));
    process.exit(1);
  }

  // 2. Partial context check -> expects HTTP 400 INVALID_OPERATION_CONTEXT
  const partialResp = await httpJson(
    `${base}/api/v1/sessions/${sessionId}/turns`,
    {
      method: 'POST',
      headers: authHeaders,
      body: { operationId: randomUUID(), message: '不要二手' },
    },
  );
  const partialCode = (
    partialResp.json.error as Record<string, unknown> | undefined
  )?.code;
  results.push({
    check: 'partial_context_returns_400_INVALID_OPERATION_CONTEXT',
    status:
      partialResp.status === 400 && partialCode === 'INVALID_OPERATION_CONTEXT'
        ? 'pass'
        : 'fail',
    detail: { http: partialResp.status, code: partialCode },
  });

  // 3. Turn A -> identical operationId replay -> changed payload OPERATION_ID_REUSED -> stale STALE_VIEW
  const opA = randomUUID();
  const payloadA = {
    message: '不要二手',
    filters: { searchPipelineMode: 'light_tag_ann_fusion' },
    operationId: opA,
    expectedRevision: sessView.revision,
    cropId: sessView.cropId ?? null,
    sourceCandidateSnapshotId: sessView.candidateSnapshotId ?? null,
  };
  const turnA = await httpJson(`${base}/api/v1/sessions/${sessionId}/turns`, {
    method: 'POST',
    headers: authHeaders,
    body: payloadA,
  });
  const turnAData = turnA.json.data as Record<string, unknown> | undefined;
  results.push({
    check: 'turn_A_commit',
    status:
      turnA.status >= 200 &&
      turnA.status < 300 &&
      turnAData?.operationId === opA &&
      turnAData?.replayed === false
        ? 'pass'
        : 'fail',
    detail: { http: turnA.status, view: turnAData?.view, replayed: turnAData?.replayed },
  });

  const replayA = await httpJson(`${base}/api/v1/sessions/${sessionId}/turns`, {
    method: 'POST',
    headers: authHeaders,
    body: payloadA,
  });
  const replayAData = replayA.json.data as Record<string, unknown> | undefined;
  results.push({
    check: 'turn_A_identical_retry_replays',
    status:
      replayA.status >= 200 &&
      replayA.status < 300 &&
      replayAData?.replayed === true &&
      JSON.stringify(replayAData?.view) === JSON.stringify(turnAData?.view)
        ? 'pass'
        : 'fail',
    detail: { http: replayA.status, view: replayAData?.view, replayed: replayAData?.replayed },
  });

  const reusedA = await httpJson(`${base}/api/v1/sessions/${sessionId}/turns`, {
    method: 'POST',
    headers: authHeaders,
    body: { ...payloadA, message: '只看天猫' },
  });
  const reusedCode = (
    reusedA.json.error as Record<string, unknown> | undefined
  )?.code;
  results.push({
    check: 'turn_A_changed_payload_returns_409_OPERATION_ID_REUSED',
    status:
      reusedA.status === 409 && reusedCode === 'OPERATION_ID_REUSED'
        ? 'pass'
        : 'fail',
    detail: { http: reusedA.status, code: reusedCode },
  });

  const staleB = await httpJson(`${base}/api/v1/sessions/${sessionId}/turns`, {
    method: 'POST',
    headers: authHeaders,
    body: {
      ...payloadA,
      message: '预算不超过200元',
      operationId: randomUUID(),
    },
  });
  const staleError = staleB.json.error as Record<string, unknown> | undefined;
  results.push({
    check: 'turn_B_stale_revision_returns_409_STALE_VIEW_with_currentView',
    status:
      staleB.status === 409 &&
      staleError?.code === 'STALE_VIEW' &&
      Boolean((staleError?.details as Record<string, unknown> | undefined)?.currentView)
        ? 'pass'
        : 'fail',
    detail: { http: staleB.status, error: staleError },
  });

  console.log(JSON.stringify({ target: base, results }, null, 2));
  if (results.some((r) => r.status !== 'pass')) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
