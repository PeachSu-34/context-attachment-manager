import os,pathlib,json,re,http.client,socket,time
class Pipe:
 def makefile(self,*args):return self.f
def snapshot():
 x=Pipe()
 cfg=(pathlib.Path(os.environ['APPDATA'])/'io.github.clash-verge-rev.clash-verge-rev'/'clash-verge.yaml').read_text('utf8')
 pipe=re.search(r'(?m)^external-controller-pipe: (.+)',cfg)[1].strip().strip("'\"")
 if not pipe.startswith(chr(92)*2+'.'+chr(92)+'pipe'+chr(92)+'verge-mihomo-') or not re.fullmatch('[a-zA-Z0-9_-]+',pipe.split(chr(92))[-1]):raise ValueError('Unexpected local pipe')
 if not os.path.exists(pipe):pipe=pipe.replace('sidecar-release','production')
 with open(pipe,'r+b',buffering=0) as raw:
  import io
  x.f=io.BufferedReader(raw)
  raw.write(b'GET /connections HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
  r=http.client.HTTPResponse(x);r.begin()
  assert r.status==200,r.status
  return json.load(r)

import threading,ctypes,datetime,sys,logging,logging.handlers
root=pathlib.Path(__file__).resolve().parent
def counts(a):
 def monitor(c):
  m=c['metadata']
  process=(m.get('process') or '').lower()
  host=(m.get('host') or '').lower().rstrip('.')
  if host in ('127.0.0.1','localhost','::1') or m.get('destinationIP') in ('127.0.0.1','::1'):return False
  return process=='codex.exe' or (process in ('node.exe','node') and host in ('chatgpt.com','api.openai.com','chat.openai.com'))
 return {c['id']:int(c['upload']) for c in a['connections'] or [] if monitor(c)}
class Meter:
 def __init__(self):
  self.last=None;self.high=0;self.warned=set();self.loud=False;self.quiet=0
 def step(self,now,w):
  dt=now-self.t if self.last is not None else 0
  valid=0<dt<=5
  diffs={k:max(0,n-self.last.get(k,0)) for k,n in w.items()} if valid else {}
  delta=sum(diffs.values());rate=delta/dt if valid else 0
  self.high=self.high+dt if rate>1000000 else 0
  self.quiet=self.quiet+dt if valid and rate<=1000000 else 0
  if self.quiet>=10 or not valid:self.loud=False
  big={k for k,u in w.items() if u>20000000}
  fresh=big-self.warned if valid else set()
  self.warned=big
  self.cross=max((w[k] for k in fresh),default=0)
  self.fast=max(diffs.values(),default=0)/dt if valid else 0
  speed=self.high>=6 and not self.loud
  new=bool(fresh) and not self.loud
  alarm=speed or new
  if alarm:self.loud=True
  self.reason='单连接累计首次超过 20 MB' if new else '总上行连续 6 秒超过 1 MB/s'
  self.last=w;self.t=now
  return delta,rate,max(w.values(),default=0),alarm
def test():
 m=Meter()
 assert not m.step(0,{'idle':196000000,'b':20000000})[-1]
 assert m.step(2,{'idle':196000000,'b':20000001})[-1] and m.cross==20000001
 assert not m.step(4,{'idle':196000000,'b':20000003})[-1]
 m=Meter()
 assert [m.step(i*2,{'a':196000000,'b':i*2100000})[-1] for i in range(15)]==[False]*3+[True]+[False]*11
 assert m.cross==0 and m.fast==1050000
 for i in range(15,21):assert not m.step(i*2,{'a':196000000})[-1]
 assert m.step(42,{'a':196000000,'c':21000000})[-1]
 assert not m.step(55,{'z':21000000})[-1]
 m=Meter();m.step(0,{})
 assert not any(m.step(i*2,{'a':i*2000000})[-1] for i in range(1,11))
 print('PASS')
def popup(msg):
 ctypes.windll.user32.MessageBoxW(None,msg,'Codex 上行提醒',0x40030)
def main():
 kernel=ctypes.WinDLL('kernel32',use_last_error=True)
 kernel.CreateMutexW.restype=ctypes.c_void_p
 lock=kernel.CreateMutexW(None,False,'Local\\CodexUploadMeterV1')
 if not lock or ctypes.get_last_error()==183:return
 log=logging.getLogger('meter');log.setLevel(logging.INFO)
 handler=logging.handlers.RotatingFileHandler(root/'traffic.log',maxBytes=2000000,backupCount=3,encoding='utf8')
 handler.setFormatter(logging.Formatter('%(asctime)s %(message)s'));log.addHandler(handler)
 m=Meter();lastalert=-1000;lastlog=-1000;window=0;top=0;largest=0;offline=None;notice=None
 (root/'pid.txt').write_text(str(os.getpid()))
 while not (root/'stop.flag').exists():
  now=time.monotonic()
  try:
   w=counts(snapshot())
  except Exception as e:
   if offline is None:offline=now;log.info('offline %s',type(e).__name__)
   m=Meter()
   if now-offline>120 and now-lastalert>1800 and (notice is None or not notice.is_alive()):
    notice=threading.Thread(target=popup,args=('已超过两分钟无法读取 Clash 计数，当前无法监测。请检查 Clash Verge 是否运行。',),daemon=True);notice.start();lastalert=now
   time.sleep(5);continue
  if offline is not None:log.info('online');offline=None;lastalert=-1000
  delta,rate,peak,alarm=m.step(now,w)
  window+=delta;top=max(top,rate);largest=max(largest,peak)
  if alarm:
   log.info('ALERT crossed_B=%d rate_Bps=%d fastest_Bps=%d',m.cross,rate,m.fast)
   if now-lastalert>=10 and (notice is None or not notice.is_alive()):
    detail=f'触发连接累计 {m.cross/1e6:.2f} MB。' if m.cross else ''
    msg=f'{m.reason}。{detail}当前 Codex 总上行 {rate/1e6:.2f} MB/s，最快连接 {m.fast/1e6:.2f} MB/s。\n累计值不等于当前速度。检查重连或大量图片任务，先点停止。若仍持续高速上传，彻底退出 Codex 后用新纯文本聊天恢复。仅提醒，未断网。'
    notice=threading.Thread(target=popup,args=(msg,),daemon=True);notice.start();lastalert=now
  if now-lastlog>=60 or alarm:
   log.info('connections=%d sampled_delta_B=%d peak_Bps=%d max_connection_B=%d',len(w),window,top,largest)
   window=top=largest=0;lastlog=now
  time.sleep(2)
 log.info('stopped')
if __name__=='__main__':
 if '--test' in sys.argv:test()
 else:main()
