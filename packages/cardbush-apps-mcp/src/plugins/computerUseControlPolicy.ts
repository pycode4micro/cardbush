// Pure client-pixel geometry. The same rectangles drive painting, hit tests and
// dispatch exclusion. Never move a surface in response to pointer hover.
export const computerUseControlPolicy = String.raw`
  sealed class BarLayout {
    public readonly Rectangle Client, StopBox;
    public readonly int Margin, Slop, Gap, Dpi;
    readonly int width, height;
    readonly double scale;
    public int Px(int value) { return (int)Math.Round(value*scale); }
    public BarLayout(int w,int h,int dpi) {
      Client=new Rectangle(0,0,w,h);
      Dpi=dpi;
      scale=Math.Max(1,Math.Min(Math.Min(w/108.0,h/44.0),dpi/96.0));
      Margin=Math.Max(0,Math.Min(Px(14),Math.Min((h-Px(44))/2,(w-Px(108))/2)));
      width=Math.Min(Px(282),w-2*Margin); height=Math.Min(Px(44),h-2*Margin);
      Gap=Px(8); Slop=Px(5);
      int stopWidth=Px(width>=Px(200)?96:62), pad=Px(5);
      StopBox=new Rectangle(width-stopWidth-pad,pad,stopWidth,height-2*pad);
    }
    public Rectangle Position(int dock) {
      int x=dock<2?(Client.Width-width)/2:dock<4?Margin:Client.Width-Margin-width;
      return new Rectangle(x,dock%2==0?Client.Height-Margin-height:Margin,width,height);
    }
    public bool InStop(Point p) {
      if(!StopBox.Contains(p))return false;
      // Exclude the unpainted corners of the pill from the hot area.
      double radius=StopBox.Height/2.0;
      double x=p.X+0.5,y=p.Y+0.5-StopBox.Top-radius;
      double dx=Math.Max(0,Math.Max(StopBox.Left+radius-x,x-StopBox.Right+radius));
      return dx*dx+y*y<=radius*radius;
    }
    public int Avoid(int current,Point start,Point end,Rectangle element,Point? cursor,bool held) {
      // Preserve the current dock across observations to prevent jumping back
      // under a stationary cursor. A new target starts at bottom center.
      Rectangle here=Rectangle.Inflate(Position(current),Gap,Gap);
      if(!Blocks(here,start,end,element))return current;
      if(held || (cursor.HasValue && here.Contains(cursor.Value)))return -1;
      for(int i=0;i<6;i++) {
        var zone=Rectangle.Inflate(Position(i),Gap,Gap);
        if(cursor.HasValue && zone.Contains(cursor.Value))continue;
        if(!Blocks(zone,start,end,element))return i;
      }
      return -1;
    }
    // Clip the whole segment, not just the endpoints or its bounding box.
    static bool Blocks(Rectangle r,Point a,Point b,Rectangle element) {
      if(!element.IsEmpty && r.IntersectsWith(element))return true;
      double lo=0,hi=1;
      return Within(a.X,b.X,r.Left,r.Right,ref lo,ref hi) &&
        Within(a.Y,b.Y,r.Top,r.Bottom,ref lo,ref hi);
    }
    static bool Within(int a,int b,int min,int max,ref double lo,ref double hi) {
      if(a==b)return a>=min && a<=max;
      double left=(min-(double)a)/(b-(double)a), right=(max-(double)a)/(b-(double)a);
      lo=Math.Max(lo,Math.Min(left,right));hi=Math.Min(hi,Math.Max(left,right));
      return lo<=hi;
    }
  }

  sealed class StopGesture {
    Point origin;
    public bool Armed {get;private set;}
    public void Begin(BarLayout bar,Point p,bool primary) {
      origin=p; Armed=primary && bar.InStop(p);
    }
    public void Move(BarLayout bar,Point p) {
      double dx=p.X-origin.X,dy=p.Y-origin.Y;
      if(!bar.InStop(p) || dx*dx+dy*dy>bar.Slop*bar.Slop)Cancel();
    }
    public bool End(BarLayout bar,Point p,bool primary) {
      Move(bar,p);
      bool stop=Armed && primary;
      Cancel();
      return stop;
    }
    public void Cancel(){Armed=false;}
  }
`;
