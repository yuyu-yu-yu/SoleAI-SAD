import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { AddressInfo } from 'net';

interface ExampleFixtures {
  version: string;
  turns: Record<string, any>;
  refinement: Record<string, any>;
}

function loadExamples(): ExampleFixtures {
  const filePath = path.resolve(__dirname, '../../a3-zang/fixtures/examples.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as ExampleFixtures;
}

function startLoopbackDouble(examples: ExampleFixtures): Promise<{
  baseUrl: string;
  requests: Array<{ method: string; url: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
  setRefineCandidatesScenario: (mode: 'sameViewEmptyList' | 'newerViewDiscard') => void;
}> {
  const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  let refineCandidatesMode: 'sameViewEmptyList' | 'newerViewDiscard' = 'sameViewEmptyList';
  let turnAOnce = false;
  let refineStage = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '', body });

      const send = (status: number, payload: unknown) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      };

      if (req.url === examples.turns.path && req.method === 'POST') {
        if (!('expectedRevision' in body) || !('cropId' in body) || !('sourceCandidateSnapshotId' in body)) {
          return send(examples.turns.partial.http, examples.turns.partial.response);
        }
        if (body.operationId === examples.turns.A.request.operationId) {
          if (body.message !== examples.turns.A.request.message) {
            return send(examples.turns.changedPayload.http, examples.turns.changedPayload.response);
          }
          if (!turnAOnce) {
            turnAOnce = true;
            return send(200, examples.turns.A.response);
          }
          return send(200, examples.turns.retryAfterB2.response);
        }
        if (body.operationId === examples.turns.B.request.operationId) {
          return send(examples.turns.B.http, examples.turns.B.response);
        }
        if (body.operationId === examples.turns.B2.request.operationId) {
          return send(200, examples.turns.B2.response);
        }
        return send(examples.turns.busyOnCleanBase.http, examples.turns.busyOnCleanBase.response);
      }

      if (req.url === examples.refinement.path && req.method === 'POST') {
        refineStage += 1;
        if (refineStage === 1) return send(200, examples.refinement.pending);
        if (refineStage === 2) return send(200, examples.refinement.failed);
        return send(200, examples.refinement.ready);
      }

      if (req.url === '/api/v1/sessions/s-a3/candidates' && req.method === 'GET') {
        return send(200, examples.refinement[refineCandidatesMode]);
      }

      return send(404, { success: false, error: { code: 'NOT_FOUND', message: 'NOT_FOUND' } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
        setRefineCandidatesScenario: (m) => {
          refineCandidatesMode = m;
        },
      });
    });
  });
}

describe('SID-A3 v1 loopback HTTP contract verification (examples.json)', () => {
  const examples = loadExamples();

  it('verifies turns A, B(409 STALE_VIEW), B2, retryAfterB2 no-rollback, changedPayload(409), busy(503), partial(400)', async () => {
    const stub = await startLoopbackDouble(examples);
    try {
      const post = async (p: string, body: unknown) => {
        const res = await fetch(`${stub.baseUrl}${p}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: (await res.json()) as any };
      };

      const a = await post(examples.turns.path, examples.turns.A.request);
      expect(a.status).toBe(200);
      expect(a.json.data.view).toEqual({
        sessionId: 's-a3',
        revision: 13,
        cropId: 'crop-a',
        candidateSnapshotId: 'snap-4',
      });
      expect(a.json.data.replayed).toBe(false);

      const b = await post(examples.turns.path, examples.turns.B.request);
      expect(b.status).toBe(409);
      expect(b.json.error.code).toBe('STALE_VIEW');
      expect(b.json.error.details.currentView).toEqual(a.json.data.view);

      const b2 = await post(examples.turns.path, examples.turns.B2.request);
      expect(b2.status).toBe(200);
      expect(b2.json.data.view.revision).toBe(14);
      expect(b2.json.data.effectiveFilter).toEqual({
        platformsExclude: ['xianyu'],
        priceMax: '200',
      });

      const replay = await post(examples.turns.path, examples.turns.retryAfterB2.request);
      expect(replay.status).toBe(200);
      expect(replay.json.data.replayed).toBe(true);
      expect(replay.json.data.view.revision).toBe(13);
      // Client guard invariant: rev 13 replay must NOT overwrite rev 14 displayed view
      const displayedView =
        replay.json.data.view.revision < b2.json.data.view.revision
          ? b2.json.data.view
          : replay.json.data.view;
      expect(displayedView).toEqual(examples.turns.retryAfterB2.keepDisplayedView);

      const reused = await post(examples.turns.path, examples.turns.changedPayload.request);
      expect(reused.status).toBe(409);
      expect(reused.json.error.code).toBe('OPERATION_ID_REUSED');

      const busy = await post(examples.turns.path, {
        ...examples.turns.busyOnCleanBase.request,
        operationId: '41010a10-502f-48a3-acd1-2f4ceaa42199',
      });
      expect(busy.status).toBe(503);
      expect(busy.json.error.code).toBe('WRITE_BUSY');

      const partial = await post(examples.turns.path, examples.turns.partial.request);
      expect(partial.status).toBe(400);
      expect(partial.json.error.code).toBe('INVALID_OPERATION_CONTEXT');
    } finally {
      await stub.close();
    }
  });

  it('verifies refine pending, failed, sameViewEmptyList, and S3r->S4 mismatch discard', async () => {
    const stub = await startLoopbackDouble(examples);
    try {
      const postRefine = async () => {
        const res = await fetch(`${stub.baseUrl}${examples.refinement.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(examples.refinement.request),
        });
        return (await res.json()) as any;
      };
      const getCandidates = async () => {
        const res = await fetch(`${stub.baseUrl}/api/v1/sessions/s-a3/candidates`);
        return (await res.json()) as any;
      };

      const r1 = await postRefine();
      expect(r1.data.refine.status).toBe('tag_pending');

      const r2 = await postRefine();
      expect(r2.data.refine.status).toBe('tag_failed');

      stub.setRefineCandidatesScenario('sameViewEmptyList');
      const r3 = await postRefine();
      const c3 = await getCandidates();
      expect(r3.data.refine.status).toBe('ready');
      expect(c3.data.view).toEqual(r3.data.view);
      expect(c3.data.items).toEqual([]);
      expect(c3.data.cursor).toBeNull();

      stub.setRefineCandidatesScenario('newerViewDiscard');
      const r4 = await postRefine();
      const c4 = await getCandidates();
      const viewsMatch = JSON.stringify(c4.data.view) === JSON.stringify(r4.data.view);
      expect(r4.data.view.candidateSnapshotId).toBe('snap-3r');
      expect(c4.data.view.candidateSnapshotId).toBe('snap-4');
      expect(viewsMatch).toBe(false);
    } finally {
      await stub.close();
    }
  });
});
