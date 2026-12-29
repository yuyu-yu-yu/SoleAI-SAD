"""Check the local study, keeping old policies and blocked evaluations distinct."""
import collections
import json
import math
import sys
from pathlib import Path

root = Path(sys.argv[1])
def read(path):
    return json.loads((root / path).read_text())
def lines(path, prefix=''):
    return [json.loads(row[len(prefix):]) for row in (root / path).read_text().splitlines()
            if row and row.startswith(prefix)]
def require(condition, message):
    if not condition:
        raise ValueError(message)
def p95(vals):
    return sorted(vals)[math.ceil(0.95*len(vals))-1]

ab = lines('AB/runs.jsonl')
c = lines('C/runs.jsonl')
for rows in [ab,c]:
    require(len(set(row['runId'] for row in rows)) == len(rows), 'duplicate run ID')
require(len(ab)==396 and len(c)==61, 'case set changed')
manifest=json.loads(Path(__file__).with_name('sid-cases.json').read_text())
require({r['runId']:[r['case'],r.get('policy')] for r in ab+c}==manifest['cases'],'unexpected case set')
nodes=read('node-loop.json')['results']
require(sorted(r['check'] for r in nodes)==sorted(manifest['node']) and
        all(r['status']=='pass' for r in nodes),'Node contract status')
fixture=json.loads((Path(__file__).resolve().parents[1]/
    'services/api-server/test/a3-zang/fixtures/c1-synthetic-dataset.json').read_text())
truth={q['queryId']:set(q['relevantProductIds']) for q in fixture['queries']}
detail=read('C/c1-synthetic-detail.json')['records']
require(len(detail)==36 and {d['runId'] for d in detail}=={r['runId'] for r in c if r['case']=='C1'},'C1 records')
by_id={d['runId']:d for d in detail}
stats=collections.defaultdict(list)
for row in c:
    if row['case']!='C1': continue
    r=row['observed']
    q=row['condition']
    d=by_id[row['runId']]
    ids=r['topKProductIds']
    gold=truth[q['queryId']]
    require(ids==d['topKProductIds'] and len(set(ids))==len(ids)<=10 and
            set(r['relevantProductIds'])==gold and q['zeroPositiveQuery']==(not gold) and
            all(q[k]==d[k] for k in ('mode','tagVariant','queryId')),'C1 returned IDs')
    hit=len(set(ids)&gold)
    recall=hit/len(gold) if gold else None
    require(r['hits']==hit and r['denominator']==len(gold) and
            r['recallAt10']==(None if recall is None else round(recall,4)) and
            r['hardConstraintViolations']==0 and r['scannedEmbeddingCount']==d['scannedEmbeddingCount'],'C1 score')
    if row['runId']=='C1-023': require(r['initialEmptyQueryResultCount']==0 and hit==2,'empty recovery')
    if row['runId']=='C1-036': require(r['fallbackToFullVisualScope'] and hit==1,'inferred brand recovery')
    stats[q['mode']+'/'+q['tagVariant']].append((recall,r['scannedEmbeddingCount']))
require(len(stats)==6 and all(len(v)==6 and sum(x is not None for x,_ in v)==5
        for v in stats.values()),'C1 denominators')
macro={k:[round(sum(x or 0 for x,_ in v)/5,4),round(sum(y for _,y in v)/6,2)] for k,v in stats.items()}
summary_c=read('C/summary.json')['groups']
for group in summary_c:
    require(group['total']==sum(r['case']==group['case'] for r in c),'C group totals')
require(len({(r['condition']['mode'],r['condition']['tagVariant'],r['condition']['queryId'])
    for r in c if r['case']=='C1'})==36,'C1 matrix')
delayed={};mis=0
for r in ab:
    case,o,policy=r['case'],r['observed'],r.get('policy')
    if case in ('A1','A2'):
        mis+=o['afterMembers']!=(['Q'] if case=='A1' else ['P'])
    if case=='A3':
        good=o['membersBeforeRelease']==o['membersAfterRelease']==['Q']
        mis+=not good
        tally=delayed.setdefault(policy,dict(setCorrect=0,keyIsolated=0 if policy!='Off' else None,passed=0))
        tally['setCorrect']+=good
        if policy!='Off': tally['keyIsolated']+=not o['cacheKeyPolluted']
        tally['passed']+=r['status']=='pass'
        require((o['revAfterCommit']==42 and good and not o['cacheKeyPolluted'])==(r['status']=='pass'),'A3 outcomes')
require(mis==40 and delayed['Rows']==dict(setCorrect=10,keyIsolated=0,passed=0),'control reasons')
audit=lines('publication.log','AUDIT ')
ties=[r for r in audit if r['scenario']=='tie']
pub=[r for r in audit if r['scenario']=='publication']
require(len(ties)==len({(r['field'],r['reverse']) for r in ties})==20 and
        all(r['recheck'] and not r['eligible'] and r['totalFen'] is None for r in ties),'quote ties')
require(len(pub)==len({(r['mode'],r['twice']) for r in pub})==6 and
        all(r['attempts']==2 and r['prices']==([] if r['twice'] else ['179'])
        and r['cursors']==r['snapshots']==int(not r['twice']) for r in pub),'snapshot race')
require(audit[-1]==dict(scenario='complete',status='pass') and len(audit)==30 and
        'CURSOR_ROLLBACK old=12 retry=13 cursors=1' in (root/'http.log').read_text(),'publication suite')
bounds=lines('client.log','BOUNDARY=')
require({r['candidateItemId']:r['action'] for r in bounds}==
        {'q-'+k:('blocked' if k in ('oos','changed') else 'review')
         for k in ('missing','changed','expired','wrong','error','oos','ship','timeout')}
         and all(r['deliveredTotalFen'] is None for r in bounds),'handoff outcomes')
for row in ab:
    ref = row.get('policy') == 'M0' and row['case'] in ('A1','A2','A3')
    ref |= row.get('policy') == 'Rows' and row['case'] in ('A2','A3')
    require(row['status']==('fail' if ref else 'pass'),row['runId'])
for row in c:
    require(row['status']=={'C1_FORMAL':'blocked','C2_DEVICE':'not_run'}.get(row['case'],'pass'),row['runId'])
cache=read('AB/exp-a-detail.json')['sharingReport']
shared=cache['R1']['combinedCrossWorker']
require(shared['hits']==200 and shared['originBuilds']==0, 'Redis sharing')
for name in ('M1','R1'):
    require(cache[name]['distinctPids'],'worker isolation')
    for which,count in [('combinedCrossWorker',200),('inProcessControlWorker1',100)]:
        run=cache[name][which]
        for metric in ('lookup','endToEnd'):
            samples=run[metric+'SamplesMs']
            require(len(samples)==count and all(x>=0 and math.isfinite(x) for x in samples)
                    and abs(p95(samples)-run[metric+'Latency']['p95Ms'])<=0.000501,'cache P95 '+name+which+metric)
require(cache['M1']['combinedCrossWorker']['hits']==0 and
        cache['M1']['combinedCrossWorker']['originBuilds']==200,'locality')
a=read('AB/exp-a-detail.json')
require(all(a['unrelatedUpdateReport'][p]['originBuildsAfterUnrelatedUpdate']==100 for p in ['M1','R1']),'global invalidation')
require(all(r['hits']==100 for r in (cache['M1']['inProcessControlWorker1'],cache['R1']['inProcessControlWorker1'])),'local hits')
require(all(r['status']=='pass' for r in ab if r['case'].startswith('B')),'write checks')
def summary(run):
    return {k:v for k,v in run.items() if not k.endswith('SamplesMs')}
s=lines('server.log','CROP_TEST=')
require(len(s)==6 and all(r['brand']=='Nike' and r['userEdited'] and r['source']==r['active']
    and r['status']=='ready' for r in s[:4]),'stale crop status')
views=read('database.json')
row=next(r for r in views if r['sessionId']=='s-dart' and r['turnIndex']==5)
require(row['priceMin'] is None and row['priceMax']=='200' and json.loads(row['excluded'])==['xianyu']
        and row['offers'].endswith(' Tao') and ',' not in row['offers'],'budget')
events={r['productId']:r['events'] for r in read('observations.json')}
require(events.get('Tao')==events.get('q-same')==1 and not {'q-wrong','q-timeout','q-error'} & events.keys(),'event isolation')
require(len(lines('client.log','BOUNDARY='))==8 and len(read('node-loop.json')['results'])==7,'HTTP')
sample=[t for t in lines('client.log','TIMING=') if not t['warmup']]
require(len(sample)==30 and len(lines('client.log','TIMING='))==33,'incomplete sample')
out={'AB':dict(collections.Counter(r['status'] for r in ab)),
     'C':dict(collections.Counter(r['status'] for r in c)),
     'loopbackOnly':{'n':len(sample),'warmups':3,'nearestRankP95ms':
        {k:p95([r[k] for r in sample]) for k in ('turnMs','warmQuoteMs')}},
     'M1':summary(cache['M1']['combinedCrossWorker']),'R1':summary(shared),
     'C1_recall_scans':macro,'A3':delayed,'candidateMismatches':mis,
     'publicationTrials':len(pub),'tieTrials':len(ties)}
(root/'verified.json').write_text(json.dumps(out,indent=2)+'\n')
print(json.dumps(out['loopbackOnly']))
