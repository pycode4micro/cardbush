import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { computerUseControlLabels } from '../dist/plugins/computerUsePresentation.js';
import { computerUseControlPolicy } from '../dist/plugins/computerUseControlPolicy.js';
import { computerUseControlView } from '../dist/plugins/computerUseControlView.js';
import { controlBarMarkerValue, controlLayerMarker } from '../dist/plugins/computerUseCaptureLayers.js';
import { runComputerUsePowerShell } from '../dist/plugins/computerUsePowerShell.js';

const windows = { skip: process.platform !== 'win32', timeout: 20000 };
const run = async script => JSON.parse(await runComputerUsePowerShell(script,{
  timeoutMs:15000, env:process.env, cwd:process.cwd(),
}));
test('control labels and accessible status follow the active locale',()=>{
  const en=computerUseControlLabels('en-US'), zh=computerUseControlLabels('zh-CN');
  assert.equal(en.stop,'Stop'); assert.equal(zh.stop,'停止');
  for(const phase of ['paused','waiting','idle','active']){
    assert.notEqual(en[phase].status,zh[phase].status);
    for(const labels of [en,zh]){
      assert.ok(labels[phase].accessible.includes(labels[phase].status));
      assert.match(labels[phase].accessible,/Esc/);
    }
  }
});

// Exercise the same native classes used for painting and mouse dispatch. No
// test here installs hooks, starts a window or injects a desktop event.
test('bar placement clears the entire action and stays put on takeover, drag and narrow clients',windows,async()=>{
  const values=await run(String.raw`
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
public static class Test {
${computerUseControlPolicy}
  public static int Check() {
    int tests=0;
    foreach(int dpi in new[]{96,120,144,192,240}) {
      foreach(int w in new[]{80,109,178,220,319,600,1280}) {
        foreach(int h in new[]{40,48,75,180,700}) {
          var layout=new BarLayout(w,h,dpi);
          var bottom=layout.Position(0);
          if(Math.Abs(bottom.Left*2+bottom.Width-w)>1 || bottom.Top*2+bottom.Height<h)throw new Exception("not bottom center");
          for(int i=0;i<6;i++) {
            var zone=layout.Position(i);
            if(!layout.Client.Contains(zone) || !new Rectangle(Point.Empty,zone.Size).Contains(layout.StopBox))throw new Exception("clipped");
          }
          Point p=new Point(w/2,bottom.Top+bottom.Height/2);
          if(layout.Avoid(0,p,p,Rectangle.Empty,null,true)!=-1 ||
             layout.Avoid(0,p,p,Rectangle.Empty,p,false)!=-1)throw new Exception("moved during press or hover");
          int next=layout.Avoid(0,p,p,Rectangle.Empty,null,false);
          if(next>=0 && (layout.Position(next).Contains(p) || layout.Avoid(next,p,p,Rectangle.Empty,null,false)!=next))
            throw new Exception("obstructed or unstable");
          if(h==40 && w==80 && next!=-1)throw new Exception("no room");
          if(h==700 && next!=1)throw new Exception("expected upper dock");
          tests++;
        }
      }
    }
    var b=new BarLayout(1000,600,96);
    Point l=new Point(20,560),r=new Point(980,560),a=new Point(500,40),z=new Point(500,560);
    if(b.Avoid(0,l,r,Rectangle.Empty,null,false)!=1)throw new Exception("horizontal drag crosses bar");
    if(b.Avoid(0,a,z,Rectangle.Empty,null,false)<2)throw new Exception("vertical drag crosses both centers");
    if(b.Avoid(0,l,l,new Rectangle(15,545,410,20),null,false)!=1)throw new Exception("element edge");
    if(b.Avoid(0,l,l,Rectangle.Empty,null,false)!=0)throw new Exception("moved unnecessarily");
    if(b.Avoid(0,z,z,Rectangle.Empty,a,false)<2)throw new Exception("moved under user cursor");
    return tests;
  }
}
'@
[Test]::Check()`);
  assert.equal(values,175);
});

test('native painting leaves room for the full wordmark and colored stop indicator at each scale',windows,async()=>{
  const result=await run(String.raw`
Add-Type -ReferencedAssemblies System.Drawing,System.Windows.Forms -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;
public static class Viewer {
${computerUseControlPolicy}
${computerUseControlView}
  public static int Render(int dpi,string status,string stop) {
    var bar=new BarLayout(920,580,dpi);
    var size=bar.Position(0).Size;
    using(var bitmap=new Bitmap(size.Width,size.Height))
    using(var graphics=Graphics.FromImage(bitmap)) {
      PaintBar(graphics,bar,new Rectangle(Point.Empty,size),status,stop,liveColor,false);
      int lastWhite=0;
      for(int y=0;y<size.Height;y++)
        for(int x=bar.Px(39);x<bar.StopBox.Left-bar.Gap;x++){
          var pixel=bitmap.GetPixel(x,y);
          if(pixel.R>180 && pixel.G>180 && pixel.B>180)lastWhite=Math.Max(x,lastWhite);
        }
      if(bitmap.GetPixel(bar.StopBox.Left+bar.Px(14),size.Height/2).ToArgb()!=stopColor.ToArgb())throw new Exception("missing stop indicator");
      return lastWhite*96/dpi;
    }
  }
}
'@
96,120,144,192 | ForEach-Object {[Viewer]::Render($_,'Working','Stop')} | ConvertTo-Json -Compress`);
  for(const right of result)assert.ok(right>80 && right<115,`unexpected wordmark end ${right}`);
});

test('stop requires a matching, stationary primary press and is single-use',windows,async()=>{
  const checks=await run(String.raw`
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
public static class Test {
${computerUseControlPolicy}
  public static bool[] Check() {
    var b=new BarLayout(850,600,96);
    var g=new StopGesture();
    var p=new Point(b.StopBox.Left+16,20);
    var moved=new Point(p.X+b.Slop+1,p.Y);
    var status=new Point(65,p.Y);
    bool orphan=g.End(b,p,true);
    g.Begin(b,p,false);bool secondary=g.End(b,p,true);
    g.Begin(b,status,true);bool dragIn=g.End(b,p,true);
    g.Begin(b,p,true);g.Move(b,status);bool dragBack=g.End(b,p,true);
    g.Begin(b,p,true);bool slop=g.End(b,moved,true);
    g.Begin(b,p,true);g.Cancel();bool cancelled=g.End(b,p,true);
    g.Begin(b,p,true);bool mixed=g.End(b,p,false);
    g.Begin(b,p,true);bool valid=g.End(b,new Point(p.X+1,p.Y+1),true);
    bool replay=g.End(b,p,true);
    Point corner=b.StopBox.Location;
    g.Begin(b,corner,true);bool unpainted=g.End(b,corner,true);
    g.Begin(b,new Point(p.X,b.StopBox.Top),true);bool outside=g.End(b,new Point(p.X,b.StopBox.Top-1),true);
    return new[]{orphan,secondary,dragIn,dragBack,slop,cancelled,mixed,valid,replay,outside,unpainted};
  }
}
'@
[Test]::Check()|ConvertTo-Json -Compress`);
  assert.deepEqual(checks,[false,false,false,false,false,false,false,true,false,false,false]);
});

test('input preflight rejects a control bar even though it belongs to the requested root',windows,async()=>{
  const source=await readFile(new URL('../src/plugins/computerUseRuntime.ts',import.meta.url),'utf8');
  const method=source.match(/  public static long RootWindowAt\(int x,int y\)\{[\s\S]*?\n  \}/)[0]
    .replace('${controlLayerMarker}',controlLayerMarker).replace('${controlBarMarkerValue}',String(controlBarMarkerValue));
  const result=await run(String.raw`
Add-Type -TypeDefinition @'
using System;
public static class Test {
  struct POINT {public int x,y;}
  static IntPtr WindowFromPoint(POINT p){return new IntPtr(p.x);}
  static IntPtr GetProp(IntPtr h,string key){return h.ToInt32()==12 && key=="${controlLayerMarker}"?new IntPtr(${controlBarMarkerValue}):IntPtr.Zero;}
  static IntPtr GetAncestor(IntPtr h,int flags){return new IntPtr(101);}
${method}
}
'@
@(0,11,12,13) | ForEach-Object {[Test]::RootWindowAt($_,1)} | ConvertTo-Json -Compress`);
  assert.deepEqual(result,[0,101,0,101]);
});

test('post-move guard blocks a new popup, cursor drift or focus loss without clicking',windows,async()=>{
  const source=await readFile(new URL('../src/plugins/computerUseRuntime.ts',import.meta.url),'utf8');
  const method=source.match(/  public static void CheckPointer\(int x,int y\)\{[\s\S]*?\n  \}/)[0];
  const result=await run(String.raw`
Add-Type -TypeDefinition @'
using System;
public static class Test {
  struct POINT {public int x,y;}
  static IntPtr ExpectedWindow=new IntPtr(8);
  static int Mode;
  static void CheckTarget(){if(Mode==1)throw new InvalidOperationException();}
  static bool GetCursorPos(out POINT p){p=new POINT{x=Mode==2?9:10,y=20};return Mode!=3;}
  static long RootWindowAt(int x,int y){return Mode==4?12:8;}
${method}
  public static bool Allowed(int mode) {
    Mode=mode;
    try{CheckPointer(10,20);return true;}catch(InvalidOperationException){return false;}
  }
}
'@
0..4 | ForEach-Object {[Test]::Allowed($_)} | ConvertTo-Json -Compress`);
  assert.deepEqual(result,[true,false,false,false,false]);
});
