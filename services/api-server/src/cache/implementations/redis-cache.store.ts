import { Injectable, OnModuleDestroy } from '@nestjs/common';
import * as net from 'node:net';
import { performance } from 'node:perf_hooks';
import { CacheStore } from '../interfaces/cache-store.interface';

export interface RedisCacheStoreOptions {
  url: string;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface RedisCacheStoreStats {
  gets: number;
  hits: number;
  misses: number;
  sets: number;
  deletes: number;
  timeouts: number;
  errors: number;
  bytesRead: number;
  bytesWritten: number;
  lookupLatenciesMs: number[];
}

type RespValue = string | number | null | RespValue[];

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  commandName: string;
}

class RespError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RespError';
  }
}

export class RedisTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedisTimeoutError';
  }
}

export class RedisConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedisConnectionError';
  }
}

function encodeRespCommand(args: Array<string | number>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.from(String(arg), 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'));
    parts.push(buf);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

function tryParseResp(
  buffer: Buffer,
  offset = 0,
): { value: RespValue; nextOffset: number } | null {
  if (offset >= buffer.length) return null;
  const prefix = buffer[offset];

  if (prefix === 0x2b /* + */ || prefix === 0x2d /* - */ || prefix === 0x3a /* : */) {
    const crlf = buffer.indexOf('\r\n', offset + 1);
    if (crlf === -1) return null;
    const text = buffer.subarray(offset + 1, crlf).toString('utf8');
    if (prefix === 0x2b) return { value: text, nextOffset: crlf + 2 };
    if (prefix === 0x3a) return { value: Number(text), nextOffset: crlf + 2 };
    throw new RespError(text);
  }

  if (prefix === 0x24 /* $ */) {
    const crlf = buffer.indexOf('\r\n', offset + 1);
    if (crlf === -1) return null;
    const length = Number(buffer.subarray(offset + 1, crlf).toString('utf8'));
    if (length === -1) return { value: null, nextOffset: crlf + 2 };
    const start = crlf + 2;
    const end = start + length;
    if (buffer.length < end + 2) return null;
    const str = buffer.subarray(start, end).toString('utf8');
    return { value: str, nextOffset: end + 2 };
  }

  if (prefix === 0x2a /* * */) {
    const crlf = buffer.indexOf('\r\n', offset + 1);
    if (crlf === -1) return null;
    const count = Number(buffer.subarray(offset + 1, crlf).toString('utf8'));
    if (count === -1) return { value: null, nextOffset: crlf + 2 };
    const items: RespValue[] = [];
    let cursor = crlf + 2;
    for (let i = 0; i < count; i += 1) {
      const parsed = tryParseResp(buffer, cursor);
      if (!parsed) return null;
      items.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }

  throw new RespError(`UNEXPECTED_RESP_PREFIX:${prefix}`);
}

@Injectable()
export class RedisCacheStore implements CacheStore, OnModuleDestroy {
  private readonly host: string;
  private readonly port: number;
  private readonly password: string | null;
  private readonly dbIndex: number;
  private timeoutMs: number;
  private socket: net.Socket | null = null;
  private connectingPromise: Promise<net.Socket> | null = null;
  private readBuffer: Buffer = Buffer.alloc(0);
  private pending: PendingCommand[] = [];
  private closed = false;
  private injectedReadError: Error | null = null;
  private injectedWriteError: Error | null = null;
  private stats: RedisCacheStoreStats = this.emptyStats();

  constructor(options: RedisCacheStoreOptions) {
    const parsed = new URL(options.url);
    if (parsed.protocol !== 'redis:') {
      throw new Error(`UNSUPPORTED_REDIS_PROTOCOL:${parsed.protocol}`);
    }
    this.host = parsed.hostname || '127.0.0.1';
    this.port = parsed.port ? Number(parsed.port) : 6379;
    this.password = parsed.password ? decodeURIComponent(parsed.password) : null;
    const pathDb = parsed.pathname.replace(/^\//, '');
    this.dbIndex = pathDb ? Number(pathDb) : 0;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 50);
  }

  setTimeoutMs(timeoutMs: number) {
    this.timeoutMs = Math.max(1, timeoutMs);
  }

  setFaultInjection(faults: {
    readError?: Error | null;
    writeError?: Error | null;
  }) {
    if ('readError' in faults) this.injectedReadError = faults.readError ?? null;
    if ('writeError' in faults) this.injectedWriteError = faults.writeError ?? null;
  }

  getStats(): RedisCacheStoreStats {
    return {
      ...this.stats,
      lookupLatenciesMs: [...this.stats.lookupLatenciesMs],
    };
  }

  resetStats() {
    this.stats = this.emptyStats();
  }

  async get<T>(key: string): Promise<T | null> {
    this.stats.gets += 1;
    const startedAt = performance.now();
    try {
      if (this.injectedReadError) {
        throw this.injectedReadError;
      }
      const raw = await this.sendCommand(['GET', key]);
      const elapsed = performance.now() - startedAt;
      this.stats.lookupLatenciesMs.push(elapsed);
      if (raw === null) {
        this.stats.misses += 1;
        return null;
      }
      if (typeof raw !== 'string') {
        this.stats.misses += 1;
        return null;
      }
      this.stats.bytesRead += Buffer.byteLength(raw, 'utf8');
      try {
        const parsed = JSON.parse(raw) as T;
        this.stats.hits += 1;
        return parsed;
      } catch {
        this.stats.misses += 1;
        return null;
      }
    } catch (error) {
      const elapsed = performance.now() - startedAt;
      this.stats.lookupLatenciesMs.push(elapsed);
      if (error instanceof RedisTimeoutError) {
        this.stats.timeouts += 1;
      } else {
        this.stats.errors += 1;
      }
      throw error;
    }
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    this.stats.sets += 1;
    try {
      if (this.injectedWriteError) {
        throw this.injectedWriteError;
      }
      const serialized = JSON.stringify(value);
      this.stats.bytesWritten += Buffer.byteLength(serialized, 'utf8');
      if (ttlSeconds && ttlSeconds > 0) {
        await this.sendCommand(['SET', key, serialized, 'EX', Math.ceil(ttlSeconds)]);
      } else {
        await this.sendCommand(['SET', key, serialized]);
      }
    } catch (error) {
      if (error instanceof RedisTimeoutError) {
        this.stats.timeouts += 1;
      } else {
        this.stats.errors += 1;
      }
      throw error;
    }
  }

  async setRawString(key: string, raw: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds && ttlSeconds > 0) {
      await this.sendCommand(['SET', key, raw, 'EX', Math.ceil(ttlSeconds)]);
    } else {
      await this.sendCommand(['SET', key, raw]);
    }
  }

  async getRawString(key: string): Promise<string | null> {
    const res = await this.sendCommand(['GET', key]);
    return typeof res === 'string' ? res : null;
  }

  async delete(key: string): Promise<void> {
    this.stats.deletes += 1;
    await this.sendCommand(['DEL', key]);
  }

  async deleteMany(keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    this.stats.deletes += keys.length;
    const res = await this.sendCommand(['DEL', ...keys]);
    return typeof res === 'number' ? res : 0;
  }

  async ping(): Promise<string> {
    const res = await this.sendCommand(['PING']);
    return typeof res === 'string' ? res : String(res);
  }

  async ttl(key: string): Promise<number> {
    const res = await this.sendCommand(['TTL', key]);
    return typeof res === 'number' ? res : -2;
  }

  async typeOf(key: string): Promise<string> {
    const res = await this.sendCommand(['TYPE', key]);
    return typeof res === 'string' ? res : 'none';
  }

  async scanKeys(pattern: string, count = 200): Promise<string[]> {
    const keys: string[] = [];
    let cursor = '0';
    for (let guard = 0; guard < 1000; guard += 1) {
      const reply = await this.sendCommand(['SCAN', cursor, 'MATCH', pattern, 'COUNT', count]);
      if (!Array.isArray(reply) || reply.length < 2) break;
      cursor = String(reply[0] ?? '0');
      const batch = reply[1];
      if (Array.isArray(batch)) {
        for (const item of batch) {
          if (typeof item === 'string') keys.push(item);
        }
      }
      if (cursor === '0') break;
    }
    return [...new Set(keys)];
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    const pattern = prefix.endsWith('*') ? prefix : `${prefix}*`;
    const keys = await this.scanKeys(pattern);
    if (keys.length === 0) return 0;
    let deleted = 0;
    for (let i = 0; i < keys.length; i += 100) {
      deleted += await this.deleteMany(keys.slice(i, i + 100));
    }
    return deleted;
  }

  async configGet(param: string): Promise<Record<string, string>> {
    const reply = await this.sendCommand(['CONFIG', 'GET', param]);
    const result: Record<string, string> = {};
    if (Array.isArray(reply)) {
      for (let i = 0; i + 1 < reply.length; i += 2) {
        result[String(reply[i])] = String(reply[i + 1]);
      }
    }
    return result;
  }

  async info(section?: string): Promise<string> {
    const reply = await this.sendCommand(section ? ['INFO', section] : ['INFO']);
    return typeof reply === 'string' ? reply : '';
  }

  async close(): Promise<void> {
    this.closed = true;
    this.destroySocket(new RedisConnectionError('REDIS_CLIENT_CLOSED'));
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  private async sendCommand(args: Array<string | number>): Promise<RespValue> {
    if (this.closed) {
      throw new RedisConnectionError('REDIS_CLIENT_CLOSED');
    }
    const socket = await this.ensureConnected();
    const commandName = String(args[0] ?? 'CMD');
    const payload = encodeRespCommand(args);

    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pending.findIndex((item) => item.timer === timer);
        if (idx !== -1) this.pending.splice(idx, 1);
        const err = new RedisTimeoutError(
          `REDIS_COMMAND_TIMEOUT:${commandName}:${this.timeoutMs}ms`,
        );
        this.destroySocket(err);
        reject(err);
      }, this.timeoutMs);
      timer.unref?.();

      this.pending.push({ resolve, reject, timer, commandName });
      socket.write(payload, (writeErr) => {
        if (!writeErr) return;
        const idx = this.pending.findIndex((item) => item.timer === timer);
        if (idx !== -1) {
          this.pending.splice(idx, 1);
          clearTimeout(timer);
        }
        const err = new RedisConnectionError(
          `REDIS_WRITE_FAILED:${writeErr.message}`,
        );
        this.destroySocket(err);
        reject(err);
      });
    });
  }

  private async ensureConnected(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      return this.socket;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      socket.setNoDelay(true);
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(
          new RedisTimeoutError(
            `REDIS_CONNECT_TIMEOUT:${this.host}:${this.port}:${this.timeoutMs}ms`,
          ),
        );
      }, this.timeoutMs);
      timer.unref?.();

      socket.once('connect', async () => {
        if (settled) return;
        clearTimeout(timer);
        this.socket = socket;
        this.readBuffer = Buffer.alloc(0);
        this.attachSocketHandlers(socket);
        try {
          if (this.password) {
            await this.sendCommandOnSocket(socket, ['AUTH', this.password]);
          }
          if (this.dbIndex > 0) {
            await this.sendCommandOnSocket(socket, ['SELECT', this.dbIndex]);
          }
          settled = true;
          resolve(socket);
        } catch (authError) {
          settled = true;
          this.destroySocket(
            authError instanceof Error
              ? authError
              : new RedisConnectionError(String(authError)),
          );
          reject(authError);
        }
      });

      socket.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new RedisConnectionError(`REDIS_CONNECT_ERROR:${err.message}`));
      });
    }).finally(() => {
      this.connectingPromise = null;
    });

    return this.connectingPromise;
  }

  private sendCommandOnSocket(
    socket: net.Socket,
    args: Array<string | number>,
  ): Promise<RespValue> {
    const commandName = String(args[0] ?? 'CMD');
    const payload = encodeRespCommand(args);
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pending.findIndex((item) => item.timer === timer);
        if (idx !== -1) this.pending.splice(idx, 1);
        const err = new RedisTimeoutError(
          `REDIS_COMMAND_TIMEOUT:${commandName}:${this.timeoutMs}ms`,
        );
        this.destroySocket(err);
        reject(err);
      }, this.timeoutMs);
      timer.unref?.();

      this.pending.push({ resolve, reject, timer, commandName });
      socket.write(payload);
    });
  }

  private attachSocketHandlers(socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return;
      this.readBuffer =
        this.readBuffer.length === 0
          ? chunk
          : Buffer.concat([this.readBuffer, chunk]);
      this.drainBuffer();
    });

    socket.on('error', (err) => {
      if (this.socket !== socket) return;
      this.destroySocket(
        new RedisConnectionError(`REDIS_SOCKET_ERROR:${err.message}`),
      );
    });

    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.destroySocket(new RedisConnectionError('REDIS_SOCKET_CLOSED'));
    });
  }

  private drainBuffer() {
    while (this.pending.length > 0 && this.readBuffer.length > 0) {
      let parsed: { value: RespValue; nextOffset: number } | null;
      try {
        parsed = tryParseResp(this.readBuffer, 0);
      } catch (respError) {
        // Advance past the error line if it was a RESP error reply (-)
        const crlf = this.readBuffer.indexOf('\r\n');
        if (respError instanceof RespError && crlf !== -1) {
          this.readBuffer = this.readBuffer.subarray(crlf + 2);
          const item = this.pending.shift();
          if (item) {
            clearTimeout(item.timer);
            item.reject(respError);
          }
          continue;
        }
        this.destroySocket(
          respError instanceof Error
            ? respError
            : new RedisConnectionError(String(respError)),
        );
        return;
      }

      if (!parsed) return;
      this.readBuffer = this.readBuffer.subarray(parsed.nextOffset);
      const item = this.pending.shift();
      if (item) {
        clearTimeout(item.timer);
        item.resolve(parsed.value);
      }
    }
  }

  private destroySocket(reason: Error) {
    const sock = this.socket;
    this.socket = null;
    this.readBuffer = Buffer.alloc(0);
    if (sock && !sock.destroyed) {
      sock.removeAllListeners();
      sock.destroy();
    }
    const pending = this.pending.splice(0, this.pending.length);
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(reason);
    }
  }

  private emptyStats(): RedisCacheStoreStats {
    return {
      gets: 0,
      hits: 0,
      misses: 0,
      sets: 0,
      deletes: 0,
      timeouts: 0,
      errors: 0,
      bytesRead: 0,
      bytesWritten: 0,
      lookupLatenciesMs: [],
    };
  }
}
