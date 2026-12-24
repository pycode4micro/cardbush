// Native overlay template. Geometry and localized strings come from the owner.
export const computerUseControlView = String.raw`
  static readonly Color liveColor=Color.FromArgb(80,224,197);
  static readonly Color pausedColor=Color.FromArgb(255,196,119);
  static readonly Color waitingColor=Color.FromArgb(136,183,255);
  static readonly Color barColor=Color.FromArgb(35,38,43);
  static readonly Color barText=Color.FromArgb(248,249,251);
  static readonly Color stopColor=Color.FromArgb(255,141,134);
  static readonly Color dividerColor=Color.FromArgb(78,81,87);
  static readonly Color stopSurface=Color.FromArgb(52,55,60);
  static readonly Color pressedSurface=Color.FromArgb(96,54,54);
  static readonly TextFormatFlags textFlags=TextFormatFlags.SingleLine|TextFormatFlags.VerticalCenter|
    TextFormatFlags.EndEllipsis|TextFormatFlags.NoPrefix|TextFormatFlags.NoPadding;

  static GraphicsPath Capsule(Rectangle r) {
    var path=new GraphicsPath();
    path.AddArc(r.Left,r.Top,r.Height,r.Height,90,180);
    path.AddArc(r.Right-r.Height,r.Top,r.Height,r.Height,270,180);
    path.CloseFigure();
    return path;
  }
  static void PaintBar(Graphics g,BarLayout bar,Rectangle bounds,string status,string stop,Color tone,bool armed) {
    g.SmoothingMode=SmoothingMode.AntiAlias;
    g.Clear(barColor);
    Rectangle box=bar.StopBox;
    int mid=bounds.Height/2, gap=bar.Gap, separator=box.Left-gap;
    using(var edge=new Pen(dividerColor,bar.Px(1))) {
      using(var outline=Capsule(Rectangle.Inflate(bounds,-1,-1)))g.DrawPath(edge,outline);
      if(separator>bar.Px(38))g.DrawLine(edge,separator,mid-gap,separator,mid+gap);
    }
    // CardBush mark, drawn as vectors so it stays sharp at each monitor DPI.
    int icon=bar.Px(18), left=bar.Px(13), top=mid-icon/3;
    if(separator<bar.Px(38))left=(separator-icon)/2;
    if(left>=bar.Px(4))using(var pen=new Pen(tone,bar.Px(2))) {
      pen.LineJoin=LineJoin.Round;pen.StartCap=LineCap.Round;pen.EndCap=LineCap.Round;
      g.DrawLine(pen,left+icon/2,top,left+icon/2,top-bar.Px(4));
      using(var head=Capsule(new Rectangle(left,top,icon,bar.Px(13))))g.DrawPath(pen,head);
      for(int i=1;i<=2;i++)g.DrawLine(pen,left+icon*i/3,top+bar.Px(5),left+icon*i/3,top+bar.Px(8));
    }
    using(var font=new Font("Segoe UI",bar.Px(12),FontStyle.Regular,GraphicsUnit.Pixel))
    using(var brand=new Font("Segoe UI",bar.Px(13),FontStyle.Bold,GraphicsUnit.Pixel)) {
      int x=left+icon+gap, right=separator-gap;
      int title=TextRenderer.MeasureText(g,"CardBush",brand,new Size(Int32.MaxValue,Int32.MaxValue),
        textFlags & ~TextFormatFlags.EndEllipsis).Width;
      if(right-x>=title+gap+bar.Px(50)) {
        TextRenderer.DrawText(g,"CardBush",brand,new Rectangle(x,0,title,bounds.Height),barText,textFlags);
        x+=title+gap;
      }
      if(right-x>=bar.Px(26))
        TextRenderer.DrawText(g,status,font,new Rectangle(x,0,right-x,bounds.Height),tone,textFlags);
      using(var fill=new SolidBrush(armed?pressedSurface:stopSurface))
      using(var surface=Capsule(box))g.FillPath(fill,surface);
      int square=bar.Px(9);
      using(var fill=new SolidBrush(stopColor))g.FillRectangle(fill,box.Left+bar.Px(10),mid-square/2,square,square);
      x=box.Left+bar.Px(25);right=box.Right-gap;
      if(box.Width>=bar.Px(90)) {
        var key=new Rectangle(right-bar.Px(30),mid-bar.Px(10),bar.Px(30),bar.Px(20));
        using(var edge=new Pen(dividerColor))g.DrawRectangle(edge,key);
        TextRenderer.DrawText(g,"Esc",font,key,Color.Gainsboro,textFlags|TextFormatFlags.HorizontalCenter);
        right=key.Left-bar.Px(4);
      }
      TextRenderer.DrawText(g,stop,font,new Rectangle(x,box.Top,right-x,box.Height),barText,textFlags);
    }
  }
`;
