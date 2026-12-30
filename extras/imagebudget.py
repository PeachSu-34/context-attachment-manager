import datetime,json,os,pathlib,re,time
from datetime import timezone
home=pathlib.Path.home()
def stamp(t):
 return datetime.datetime.fromisoformat(t.replace("Z","+00:00")).timestamp()
def estimate(raw,tid,turn,entries,root,now):
 try:
  state=json.loads((root/'state/requests'/(tid+'.json')).read_text('utf8'))['latest']
  r=state['rewrite']
  t=stamp(state['at'])
  if (state['threadId']!=tid or not turn or state.get('turnId')!=turn or
      state.get('status')!=200 or state.get('transport')!='http' or not (0<=now-t<300)
      or r.get('auto') is not True or not r.get('replaced') or not (root/'state/handoff/off').is_file()):
   return raw
  after=int(r['decodedAfter'])
  if not 0<after<int(r['decodedBefore']):return raw
  return min(raw,after+sum(n for ts,n in entries if ts>=t))
 except (ValueError,OSError,KeyError,TypeError,AttributeError):return raw
def main():
 tid=os.environ.get('CODEX_THREAD_ID','')
 if not re.fullmatch('[0-9a-f-]{36}',tid):raise SystemExit('Unknown thread')
 p=next((home/'.codex/sessions').glob('*/*/*/*'+tid+'.jsonl'),None)
 if not p:raise SystemExit('No local session')
 size=0;turn=None;entries=[]
 with p.open('rb') as f:
  for line in f:
   if b'"type":"compacted"' in line[:90]:size=0;entries=[]
   if b'"type":"task_started"' in line[:165]:
    turn=json.loads(line)['payload'].get('turn_id')
   if b'data:image' in line and (b'"type":"response_item"' in line[:90] or b'"type":"compacted"' in line[:90]):
    size+=len(line)
    try:ts=stamp(json.loads(line)['timestamp'])
    except (ValueError,KeyError,TypeError):ts=float('inf')
    entries.append((ts,len(line)))
 root=home/'.codex-attachment-manager'
 # A request can finish just before CAM publishes its rewrite report.
 # Give the report a bounded grace period without replaying the request.
 for attempt in range(5):
  out=estimate(size,tid,turn,entries,root,datetime.datetime.now(timezone.utc).timestamp())
  if out<12000000 or attempt==4 or not (root/'state/handoff/off').is_file():break
  time.sleep(.25)
 mode='ADVISORY: continue one image at a time; reuse local paths; check actual traffic' if out>=12000000 else 'OK'
 print('Local image records MB',round(size/1e6,2),'estimated replay MB',round(out/1e6,2),mode)
if __name__=='__main__':main()
