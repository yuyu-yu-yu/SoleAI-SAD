#!/usr/bin/env node

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';

const args = parseArgs(process.argv.slice(2));

if (!args.file) {
  printUsage();
  process.exit(1);
}

const inputPath = path.resolve(args.file);
const outFullPath = path.resolve(
  args.outFull ?? 'samples/product-pool/generated/taobao-octoparse-puma-white-brown-full.json',
);
const outFirstPath = path.resolve(
  args.outFirst ?? 'samples/product-pool/generated/taobao-octoparse-puma-white-brown-first30.json',
);
const firstLimit = parsePositiveInteger(args.limit) ?? 30;

const raw = JSON.parse(await readFile(inputPath, 'utf8'));
if (!Array.isArray(raw)) {
  throw new Error('Octoparse export must be a JSON array.');
}

const result = normalizeRows(raw);
const fullPayload = {
  batchSource: 'octoparse_taobao_puma_white_brown_20260601',
  items: result.items,
};
const firstPayload = {
  batchSource: `${fullPayload.batchSource}_first${firstLimit}`,
  items: result.items.slice(0, firstLimit),
};

await mkdir(path.dirname(outFullPath), { recursive: true });
await mkdir(path.dirname(outFirstPath), { recursive: true });
await writeFile(outFullPath, `${JSON.stringify(fullPayload, null, 2)}\n`, 'utf8');
await writeFile(outFirstPath, `${JSON.stringify(firstPayload, null, 2)}\n`, 'utf8');

console.log(
  JSON.stringify(
    {
      inputPath,
      outFullPath,
      outFirstPath,
      stats: {
        rawCount: raw.length,
        validCount: result.validCount,
        dedupedCount: result.items.length,
        firstBatchCount: firstPayload.items.length,
        platformCounts: result.platformCounts,
        missingCounts: result.missingCounts,
        duplicateCount: result.duplicateCount,
        droppedCount: result.droppedCount,
      },
    },
    null,
    2,
  ),
);

function normalizeRows(rows) {
  const seen = new Set();
  const items = [];
  const platformCounts = {};
  const missingCounts = {
    title: 0,
    price: 0,
    imageUrl: 0,
    productUrl: 0,
  };
  let validCount = 0;
  let duplicateCount = 0;
  let droppedCount = 0;

  for (const [index, row] of rows.entries()) {
    const title = cleanString(row['产品名称']);
    const price = normalizePrice(row['产品价格']);
    const productUrl = cleanString(row['商品链接']);
    const imageUrl = normalizeImageUrl(row['图片地址']);

    if (!title) missingCounts.title += 1;
    if (!price) missingCounts.price += 1;
    if (!imageUrl) missingCounts.imageUrl += 1;
    if (!productUrl) missingCounts.productUrl += 1;

    if (!title || !price || !imageUrl || !productUrl) {
      droppedCount += 1;
      continue;
    }

    validCount += 1;

    const platform = detectPlatform(productUrl);
    const extractedId = cleanString(row['商品id']) ?? extractProductId(productUrl);
    const externalId =
      extractedId ?? `octoparse-${shortHash(`${platform}|${productUrl}|${title}|${index}`)}`;
    const dedupeKey = extractedId
      ? `${platform}:${externalId}`
      : `${platform}:url:${normalizeUrlForDedupe(productUrl)}`;

    if (seen.has(dedupeKey)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(dedupeKey);

    platformCounts[platform] = (platformCounts[platform] ?? 0) + 1;

    items.push({
      externalId,
      platform,
      title,
      price,
      currency: 'CNY',
      stockStatus: 'unknown',
      shopName: cleanString(row['店铺名称']) ?? undefined,
      productUrl,
      imageUrl,
      brandHint: 'PUMA',
      rawPayload: {
        source: 'octoparse_taobao_list_page',
        originalRowIndex: index,
        keyword: cleanString(row['关键词']),
        shopName: cleanString(row['店铺名称']),
        shopUrl: cleanString(row['店铺链接']),
        geoLocation: cleanString(row['地理位置']),
        paidCountText: cleanString(row['付款人数']),
        productId: cleanString(row['商品id']),
        currentPageUrl: cleanString(row['当前页面网址']),
        capturedAt: cleanString(row['当前时间']),
        pageNo: cleanString(row['页码']),
        original: row,
      },
    });
  }

  return {
    items,
    validCount,
    platformCounts,
    missingCounts,
    duplicateCount,
    droppedCount,
  };
}

function detectPlatform(productUrl) {
  const lowered = productUrl.toLowerCase();
  if (lowered.includes('tmall.com') || lowered.includes('天猫')) return 'tmall';
  return 'taobao';
}

function extractProductId(productUrl) {
  try {
    const normalized = productUrl.startsWith('//') ? `https:${productUrl}` : productUrl;
    const url = new URL(normalized);
    return (
      cleanString(url.searchParams.get('id')) ??
      cleanString(url.searchParams.get('skuId')) ??
      cleanString(url.searchParams.get('itemId'))
    );
  } catch {
    const match = productUrl.match(/[?&](?:id|skuId|itemId)=([^&#]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  }
}

function normalizePrice(value) {
  const text = cleanString(value);
  if (!text) return null;
  const match = text.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  if (!match) return null;
  return Number(match[0]).toFixed(2);
}

function normalizeImageUrl(value) {
  const text = cleanString(value);
  if (!text) return null;
  return text.startsWith('//') ? `https:${text}` : text;
}

function normalizeUrlForDedupe(value) {
  return value.trim().replace(/^https?:/i, '').replace(/#.*$/, '');
}

function shortHash(value) {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, 16);
}

function cleanString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInteger(value) {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--file' || token === '-f') parsed.file = argv[++index];
    else if (token === '--out-full') parsed.outFull = argv[++index];
    else if (token === '--out-first') parsed.outFirst = argv[++index];
    else if (token === '--limit') parsed.limit = argv[++index];
    else if (!parsed.file) parsed.file = token;
  }
  return parsed;
}

function printUsage() {
  console.log(`
Usage:
  node scripts/normalize-octoparse-taobao.mjs --file "D:\\智能比价助手\\淘宝网-商品列表页采集【网站反爬请查阅注意事项】.json"
  node scripts/normalize-octoparse-taobao.mjs --file input.json --limit 30
`);
}
