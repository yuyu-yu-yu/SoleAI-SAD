# SoleAI SID · Part III reproduction guide

This snapshot combines course baseline `fae9691`, two independent returns and the integration changes. The June revision linked in the README identifies the earlier prototype. The accompanying report evaluates the source in this directory. The original plans in `docs/a3-plan.md` and the two contributor guides describe earlier stages. Use the report and the attached evidence for the measured outcomes.

## Reproduce the controlled study

Use a fresh unpacked copy, without `.env` files, exported provider credentials or a configured seller. We used macOS arm64, Node.js 22.23.2, npm, Flutter 3.44.0 with Dart 3.12.0, SQLite 3.51, Python 3, Bash and Docker. Have the Docker engine running. Installation uses the package registries and may fetch the Redis image. The experiment uses local ports and fixed model responses. No seller or model account is needed.

Run from the SoleAI-SID root containing package.json.

```sh
npm ci --ignore-scripts --no-audit --no-fund
(cd apps/mobile-flutter && flutter pub get)
docker image inspect redis:7.4.11-alpine >/dev/null || docker pull redis:7.4.11-alpine
bash scripts/check-sid.sh
```

Results go to a fresh `artifacts/sid-*` directory. An optional first argument sets a new directory. The runner generates the Prisma client and builds the API. It runs Jest, a NestJS HTTP suite and Flutter analysis and tests, then C and A/B, the HTTP client checks and a Flutter test client against the running Nest service. The script stops its temporary API and Redis containers and drops its disposable database on exit. See the first failing log if it exits early. Production data and credentials are unnecessary. Keep the supplied evidence intact when repeating the study.

The original archive also supports a check without installing application dependencies. From the directory with the PDF, use `shasum -a 256 -c SHA256SUMS` to verify the files. To recompute the summary without overwriting the evidence, use the following commands.

```sh
dest=$(mktemp -d)
cp -R evidence "$dest/"
python3 SoleAI-SID/scripts/verify-sid.py "$dest/evidence"
cmp evidence/verified.json "$dest/evidence/verified.json"
```

## Backend-only check without Flutter or Docker

In a fresh copy, install npm dependencies as above. Use Node, SQLite CLI and Python. Leave .env absent and unset application and seller credentials. The following commands exercise the API and the price publication probes with the local Map. They omit the Redis comparison, Flutter client and full evidence verifier.

~~~sh
set -eu
unset A3_SELLER_QUOTE_URL A3_REDIS_URL
export CHECKPOINT_DISABLE=1 PRODUCT_POOL_RESUME_IMPORT_ON_START=false
npm --workspace services/api-server run prisma:generate
npm run api:build
npm --workspace services/api-server run test:unit -- --runInBand
npm --workspace services/api-server run test:a3-fang
(cd services/api-server && ../../node_modules/.bin/ts-node scripts/a3-check/loopback.ts --publication)
~~~

In the HTTP suite a temporary SQLite trigger aborts the cursor insert. The expected database exception appears in the log before CURSOR_ROLLBACK. Check the Jest exit status and the preserved revision. The publication probe closes its own database and local seller listener. The last audit event must have status pass.

## Where to look

| Question | Implementation or probe | Evidence next to the report |
| --- | --- | --- |
| What if a price changes after ranking? | SessionsService.publishInitial and writeCandidateSnapshot | publication.log has three publication modes, one or two changes per mode. Compare before/initial-and-offer.log and matched-replay.log. |
| What if equal-time observations disagree? | OfferQuoteService and HandoffService | publication.log contains ten field changes in two orders. The recheck first runs without a seller, then with a newer event. |
| Can the verifier detect damage? | scripts/test-verifier.py on disposable copies | verifier-negative.log lists the rejection reason for each change. |
| Which fields survive cache lookup? | `services/api-server/src/cache` and the local product search provider | `AB/exp-a-detail.json` includes a Redis entry, expiry, sharing and unrelated-update measurements. |
| Does every successful operation have one effect? | Turn service, Prisma schema and the B1–B4 schedules | `AB/exp-b-detail.json`, `http.log` and `database.json`. Inspect turn 5 of s-dart. |
| Can a late prediction overwrite the chosen region? | Sessions service and the loopback probe in `services/api-server/scripts/a3-check` | Compare `before/crop.jsonl` with CROP_TEST rows in `server.log`. |
| Does the actual wording affect the price bound? | The Flutter test client sends “不要二手” and “预算不超过200元” through the API | Compare `before/budget.json` with `database.json`. The former incorrectly set both bounds to 200. |
| How does dialogue handle an unsupported exclusion? | The same probe in `scripts/a3-check/old-new.ts` under the API directory, applied to two source revisions | `dialogue/C3-base.jsonl` and `dialogue/C3-merged.jsonl`. The current runner generates current results only. |
| Can a listed amount be handed to a shopper as the total? | `handoff.service.ts`, `offer-quote.service.ts`, `product_app_jump_button.dart`, `tool/check_local.dart` | HANDOFF and BOUNDARY lines in `client.log`, then `observations.json`. |
| How should C1 and C2 be interpreted? | Fixed catalogue, controlled clock and two real search paths | `C/c1-synthetic-detail.json`, `C/c2-timing-detail.json` and `photos.json`. |

All evidence paths in the table are relative to `evidence/`. The primary run has 396 A/B records. Fifty expected failures exercise the M0 and Rows comparison policies. The script fails if one of those controls unexpectedly passes. There are 59 passing C checks and two data or device gaps. Prior traces and the independent cache repeat live outside the current run counts. Environment-specific paths and terminal colour codes have been removed from the distributed logs. Timings will vary. The client P95 uses the 29th ordered observation among 30 samples after three warm-ups.

## Scope of the connected flow

The default demo uses local data. In the connected Android app set `ENABLE_BACKEND=true` and `API_BASE_URL` using Dart defines. A connected deployment needs the configured services listed in `.env.example`. The loopback fixture is an isolated test process. It is shut down when the study ends. It supplies no public demo address or account. Keep the default cache `m1` for one process. The `r1` path requires `A3_REDIS_URL`. Redis is disposable. The transactional store owns catalogue, session and quote state.

The client sends a candidate ID to `POST /api/v1/candidates/:candidateItemId/handoff`. The server checks session access and reads the listing and the scope pinned during search. A scoped product carries `rawPayload.offerScope` with sellerId, skuId and deliveryContext. The catalogue must still identify the same variant and listing. If a fresh observation is required, the server can send productId, sellerId, skuId, currency and deliveryContext to the operator-configured `A3_SELLER_QUOTE_URL`. Use an authorised HTTPS adapter. Only HTTP on 127.0.0.1 is allowed for the test fixture. Redirects are refused. The client cannot pick that endpoint.

The adapter echoes the exact scope. It provides eventId, productPriceFen, shippingFen (null for unknown), mandatoryFeesFen, discountFen, stockStatus, observedPriceAt, observedStockAt, variantMatched, conditionMatched and isPromo. A promotion requires promoEndsAt. A sellerDeadlineAt can shorten validity. Amounts are integer fen. Use timestamps with time zone. See `seller-fixture.ts` for the controlled response. The recheck budget is two seconds. The service re-reads the product version after waiting. The client confirms a valid delivered price, invites an explicit price lookup for unverified amounts, or blocks a known conflict. Native app launch is substituted in the widget tests. An authorised seller connection and physical-device check remain pilot work.

## Image and device study

The optional photo probe uses Apple Vision revision 2 on a Mac. It needs the four local originals and four catalogue images named in `local-photos.swift`. Rights to redistribute those inputs are outside this archive. The script uses two central regions from each of four photos against eight full images. The attached score table contains no image bytes or raw feature vectors.

```sh
# From services/api-server with PHOTO_ROOT pointing to the authorised project inputs
work=$(mktemp -d)
xcrun swift scripts/a3-check/local-photos.swift "$PHOTO_ROOT" "$work/features.json"
../../node_modules/.bin/ts-node scripts/a3-check/photo-retrieval.ts "$work/features.json" "$work/photos.json"
```

For a separate relevance study, use [the annotation guide](a3-zang/c1-dataset-guide.md) and [the blank form](a3-zang/c1-annotation-template.csv). Freeze a catalogue, record image rights, obtain independent judgements and reconcile disagreements before computing recall. The two central crops per image measure source recovery. The synthetic experiment measures ranking on a known fixture. Neither establishes relevance for unseen shoppers.

For device latency, record the phone, build, network, catalogue and model revision. Use elapsed time from submitting the crop to the first actionable result, then from submitting the next condition to its rendered result. Keep cold and warm runs separate, preserve timeouts and errors, and report sample count and P95 against the 4,500 and 1,800 ms targets. A warm HTTP quote and a simulated recognition deadline cannot answer those questions.

## Reading the controls

The 50 negative controls include 40 membership errors and ten Rows key-isolation failures. The two checks use different denominators. Each cross-process timing array in AB/exp-a-detail.json contains 200 samples. The same-process control contains 100. The replicate directory contains the first run's cache detail only. The second complete run supplies the main results. The second run also narrows the generated limitations and the verifier checks additional invariants. The measured service code was identical.

Run python3 scripts/test-verifier.py on a copy of the evidence directory to inject the three negative controls. The verifier checks selected properties. It does not establish statistical significance, relevance on new photos or phone performance.

The original hand-off hashes in return-manifest.json describe the two returns before integration. The separate SHA256SUMS covers the actual delivered files. The old budget, crop, dialogue and publication traces are historical controls. The matched replay uses the same two image-search interleavings before and after the fix. Run python3 ../evidence/replay.py . from this clean source directory after npm and Prisma setup. In the matched replay the local seller is available. A successful recheck can restore a valid price. The publication suite also withholds the seller response to test the unresolved case. The synthetic Q6 control is archived in before/C1-Q6.json. Check C1-036 in the current runs for the visual retry.

## Reproducible review scenarios

To inspect the four core Part III invariants beyond the aggregate summary, a reviewer can trace these scripted scenarios directly in `scripts/` and `services/api-server/scripts/a3-check/`:

1. **Concurrent turn edits & natural-language bounds**: submit two conflicting filter updates from the same revision, retry an older `operationId` after a newer turn, and verify both displayed and persisted SQLite filters using the raw Chinese messages (not pre-parsed JSON).
2. **Late recognition callbacks**: pause a recognition task after its initial read, switch the active crop and edit the brand, then release both successful and failed callbacks in separate runs to verify the active selection remains intact.
3. **Variant-scoped quote hand-off**: initiate seller verification directly from a search candidate ID, test equal-timestamp field conflicts, force a timeout, and replay a duplicate seller event to confirm idempotent observation storage.
4. **End-to-end vs. cache-lookup timing**: compare total search service P95 against Redis lookup P95 across the same 200 cross-process reads while keeping baseline negative controls visible.

Executable harnesses and the result checker live under `scripts/`, and conversation prompt templates under `services/api-server/src/prompts/conversation/`. See Sections 6 and 8 of the Part III report for the team's reflection on agentic development, verification harnesses, and AI tool trade-offs.

