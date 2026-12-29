"""Change disposable copies of three records. A corrupt copy must fail for the intended reason."""
import json, sys, tempfile, shutil, subprocess
from pathlib import Path
source=Path(sys.argv[1])
for path,field,reason in [('AB/runs.jsonl','id','unexpected case set'),
                          ('C/runs.jsonl','hits','C1 returned IDs'),
                          ('node-loop.json','node','Node contract status')]:
    with tempfile.TemporaryDirectory() as tmp:
        copy=Path(tmp)/'study'
        shutil.copytree(source,copy)
        file=copy/path
        if field=='node':
            data=json.loads(file.read_text())
            data['results'][0]['status']='fail'
            file.write_text(json.dumps(data))
        else:
            rows=list(map(json.loads,file.read_text().splitlines()))
            if field=='id': rows[0]['runId']='unexpected'
            else: next(r for r in rows if r['runId']=='C1-001')['observed']['topKProductIds']=[]
            file.write_text(''.join(json.dumps(r)+'\n' for r in rows))
        result=subprocess.run([sys.executable,str(Path(__file__).with_name('verify-sid.py')),str(copy)],
                              capture_output=True,text=True)
        if not result.returncode or 'ValueError: '+reason not in result.stderr:
            raise RuntimeError(result.stderr or 'verifier accepted corrupt copy')
        print('rejected',field,reason)
