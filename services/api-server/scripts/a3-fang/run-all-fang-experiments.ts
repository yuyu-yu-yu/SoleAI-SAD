import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { RedisCacheStore } from '../../src/cache/implementations/redis-cache.store';
import { runExperimentA } from './exp-a-cache';
import { runExperimentB } from './exp-b-concurrency';

const DEFAULT_OUT_DIR = path.resolve(__dirname, '../../../../../results');
const BASE_COMMIT = 'fae9691f4428b2e753efac000b587f7bc695602b';

function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('FAILED_TO_ALLOCATE_PORT'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function startTempDockerRedis(): Promise<{
  redisUrl: string;
  containerName: string;
  redisVersion: string;
  stop: () => void;
} | null> {
  if (process.env.A3_REDIS_URL) {
    const client = new RedisCacheStore({ url: process.env.A3_REDIS_URL, timeoutMs: 200 });
    try {
      await client.ping();
      const info = await client.info('server');
      const m = info.match(/redis_version:([^\r\n]+)/);
      return {
        redisUrl: process.env.A3_REDIS_URL,
        containerName: 'external_loopback',
        redisVersion: m ? m[1] : 'unknown',
        stop: () => undefined,
      };
    } catch {
      return null;
    } finally {
      await client.close();
    }
  }

  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
  } catch {
    return null;
  }

  const port = await getFreeLoopbackPort();
  const containerName = `soleai-a3-fang-redis-${process.pid}-${Date.now()}`;
  execFileSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      containerName,
      '-p',
      `127.0.0.1:${port}:6379`,
      'redis:7-alpine',
      'redis-server',
      '--bind',
      '0.0.0.0',
      '--port',
      '6379',
      '--maxmemory',
      '128mb',
      '--maxmemory-policy',
      'allkeys-lru',
      '--save',
      '',
      '--appendonly',
      'no',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const redisUrl = `redis://127.0.0.1:${port}`;
  let redisVersion = 'unknown';
  for (let i = 0; i < 30; i += 1) {
    const client = new RedisCacheStore({ url: redisUrl, timeoutMs: 200 });
    try {
      const pong = await client.ping();
      if (pong === 'PONG') {
        const info = await client.info('server');
        const m = info.match(/redis_version:([^\r\n]+)/);
        redisVersion = m ? m[1] : '7-alpine';
        await client.close();
        break;
      }
    } catch {
      await client.close();
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  return {
    redisUrl,
    containerName,
    redisVersion,
    stop: () => {
      try {
        execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
      } catch {
        // Already exited via --rm
      }
    },
  };
}

function parseArg(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return null;
}

async function main() {
  const outDir = path.resolve(parseArg('--out-dir') ?? DEFAULT_OUT_DIR);
  const reps = Number(parseArg('--reps') ?? '10');
  const baselineFile = parseArg('--baseline-json');
  const baselineProbeEvidence =
    baselineFile && fs.existsSync(baselineFile)
      ? JSON.parse(fs.readFileSync(baselineFile, 'utf8'))
      : null;

  fs.mkdirSync(outDir, { recursive: true });

  const dockerRedis = await startTempDockerRedis();
  let redisStopped = false;
  const stopRedisOnce = () => {
    if (redisStopped) return;
    redisStopped = true;
    dockerRedis?.stop();
  };
  process.once('exit', stopRedisOnce);
  process.once('SIGINT', () => {
    stopRedisOnce();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    stopRedisOnce();
    process.exit(143);
  });
  console.log(
    dockerRedis
      ? `[exp:a3-fang] Connected to isolated loopback Redis (${dockerRedis.redisVersion}) on ${dockerRedis.redisUrl}`
      : '[exp:a3-fang] WARNING: Redis unavailable, R1 will be marked blocked.',
  );

  try {
    console.log(`[exp:a3-fang] Running Experiment A (reps=${reps})...`);
    const expA = await runExperimentA({
      redisUrl: dockerRedis?.redisUrl ?? null,
      reps,
    });

    console.log(`[exp:a3-fang] Running Experiment B & controls (reps=${reps})...`);
    const expB = await runExperimentB({
      reps,
      baselineProbeEvidence,
    });

    const allRuns = [...expA.runs, ...expB.runs];
    const countsByCase: Record<
      string,
      { pass: number; fail: number; blocked: number; not_run: number }
    > = {};
    for (const r of allRuns) {
      countsByCase[r.case] ??= { pass: 0, fail: 0, blocked: 0, not_run: 0 };
      countsByCase[r.case][r.status] += 1;
    }

    const sqliteVersion = execFileSync('sqlite3', ['--version'], {
      encoding: 'utf8',
    }).trim();

    const summary = {
      owner: 'Fang',
      base: BASE_COMMIT,
      generatedAt: new Date().toISOString(),
      environment: {
        os: `${process.platform} (${process.arch})`,
        nodeVersion: process.version,
        sqliteVersion,
        redisAvailable: Boolean(dockerRedis),
        redisVersion: dockerRedis?.redisVersion ?? null,
        redisIsolation: dockerRedis
          ? 'loopback-only Docker redis:7-alpine (128mb, allkeys-lru, save "", appendonly no, auto-removed)'
          : 'unavailable',
      },
      commands: [
        'npm --workspace services/api-server run prisma:generate',
        'npm --workspace services/api-server run build',
        'npm --workspace services/api-server run test:unit -- --runInBand',
        'npm --workspace services/api-server run test:a3-fang',
        'npm --workspace services/api-server run exp:a3-fang',
      ],
      groups: Object.entries(countsByCase).map(([caseName, counts]) => ({
        case: caseName,
        ...counts,
      })),
      evidence: [
        'results/runs.jsonl',
        'results/summary.json',
        'results/exp-a-detail.json',
        'results/exp-b-detail.json',
        'results/REPORT.md',
        'results/README.md',
      ],
      details: {
        expA: {
          redisInspection: expA.redisInspection,
          summaryByPolicyCase: expA.summaryByPolicyCase,
          sharingReport: expA.sharingReport,
          unrelatedUpdateReport: expA.unrelatedUpdateReport,
          scopeRevocationReport: expA.scopeRevocationReport,
        },
        expB: {
          summaryByCaseSchedule: expB.summaryByCaseSchedule,
          baselineDefectControls: expB.baselineDefectControls,
        },
      },
      limitations: [
        'Synthetic product fixtures and deterministic model/seller test doubles are used; no real external marketplace APIs, live user photos, or real checkout transactions are invoked.',
        'Cross-worker sharing benchmarks use two local Node child processes over loopback TCP to a dedicated local Docker Redis 7 container; network RTT in multi-host production deployments will add LAN latency on top of loopback lookup times.',
        'Global catalogue revision (g) provides strict linearizable consistency with simple key invalidation, but an unrelated product update invalidates all cached ranking keys under the previous revision; namespace/category-scoped revisions are left for future optimization.',
        'SQLite single-writer lock limits concurrent write throughput compared to PostgreSQL; bounded busy retry + explicit 503 WRITE_BUSY preserves correctness under lock contention.',
      ],
    };

    fs.writeFileSync(
      path.join(outDir, 'runs.jsonl'),
      allRuns.map((row) => JSON.stringify(row)).join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(outDir, 'summary.json'),
      JSON.stringify(summary, null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(outDir, 'exp-a-detail.json'),
      JSON.stringify(
        {
          redisInspection: expA.redisInspection,
          summaryByPolicyCase: expA.summaryByPolicyCase,
          sharingReport: expA.sharingReport,
          unrelatedUpdateReport: expA.unrelatedUpdateReport,
          scopeRevocationReport: expA.scopeRevocationReport,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(outDir, 'exp-b-detail.json'),
      JSON.stringify(
        {
          summaryByCaseSchedule: expB.summaryByCaseSchedule,
          baselineDefectControls: expB.baselineDefectControls,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    console.log(
      `[exp:a3-fang] Completed ${allRuns.length} run records -> ${outDir}`,
    );
    console.log(JSON.stringify(countsByCase, null, 2));
  } finally {
    stopRedisOnce();
  }
}

main().catch((err) => {
  console.error('[exp:a3-fang] FAILED:', err);
  process.exit(1);
});
