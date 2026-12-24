// The managed AutomationElement client has no AutoSetFocus setting. Resolve
// the exact runtime ID again on the configured COM client and dispatch through
// that same client. Use Windows' own type library in memory (no COM registration,
// generated files, hard-coded vtable slots or global focus settings).
export const computerUseFocusScript = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Reflection;
using System.Runtime.InteropServices;

public sealed class CardBushFocusAction : ITypeLibImporterNotifySink {
  [DllImport("oleaut32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
  static extern void LoadTypeLibEx(string path, int kind, [MarshalAs(UnmanagedType.Interface)] out object library);
  public void ReportEvent(ImporterEventKind kind,int code,string msg) {}
  public Assembly ResolveRef(object typeLib) { return null; }

  readonly Assembly types;
  readonly object client;
  readonly Type api;
  object pattern;
  MethodInfo command;
  object[] arguments = new object[0];
  static object Call(Type type, object obj, string method, params object[] args) {
    return type.GetMethod(method).Invoke(obj,args);
  }
  Type Uia(string name) { return types.GetType("CardBushUIA."+name,true); }
  CardBushFocusAction() {
    object lib;
    LoadTypeLibEx(Environment.SystemDirectory + @"\UIAutomationCore.dll",2,out lib);
    try {
      types = new TypeLibConverter().ConvertTypeLibToAssembly(lib,"CardBushUIA.dll",TypeLibImporterFlags.None,this,null,null,null,null);
    } finally { Marshal.ReleaseComObject(lib); }
    api=Uia("IUIAutomation2");
    client=Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("E22AD333-B25F-460C-83D0-0581107395C9"),true));
    api.GetProperty("AutoSetFocus").SetValue(client,0,null);
    if (Convert.ToBoolean(api.GetProperty("AutoSetFocus").GetValue(client,null)))
      throw new InvalidOperationException("UI Automation automatic focus is still enabled.");
  }

  public static CardBushFocusAction Prepare(IntPtr hwnd, int pid, string runtimeId, int controlType,
      string automationId, string name, string kind, string value, bool hasValue, string observedValue, string state) {
    var action = new CardBushFocusAction();
    action.Bind(hwnd,pid,runtimeId,controlType,automationId,name,kind,value,hasValue,observedValue,state);
    return action;
  }
  void Bind(IntPtr hwnd, int pid, string runtimeId, int controlType, string automationId, string name,
      string kind, string value, bool hasValue, string observedValue, string state) {
    var element=Uia("IUIAutomationElement");
    object root=Call(api,client,"ElementFromHandle",hwnd);
    var ids=Array.ConvertAll(runtimeId.Split('.'),Int32.Parse);
    object condition=Call(api,client,"CreatePropertyCondition",30000,ids);
    object target=Call(element,root,"FindFirst",Enum.ToObject(Uia("TreeScope"),4),condition);
    if (target==null || String.Join(".", (int[])Call(element,target,"GetRuntimeId"))!=runtimeId ||
        (int)Call(element,target,"get_CurrentProcessId")!=pid ||
        (int)Call(element,target,"get_CurrentControlType")!=controlType ||
        (string)Call(element,target,"get_CurrentAutomationId")!=automationId ||
        (string)Call(element,target,"get_CurrentName")!=name ||
        (int)Call(element,target,"get_CurrentIsEnabled")==0 || (int)Call(element,target,"get_CurrentIsOffscreen")!=0)
      throw new InvalidOperationException("The accessibility element identity changed. Observe again.");

    int id;
    string method;
    switch (kind) {
      case "Invoke": id=10000; method="Invoke"; break;
      case "Value": id=10002; method="SetValue"; arguments=new object[]{value}; break;
      case "RangeValue": id=10003; method="SetValue"; arguments=new object[]{Double.Parse(value)}; break;
      case "Toggle": id=10015; method="Toggle"; break;
      case "SelectionItem": id=10010; method="Select"; break;
      case "ExpandCollapse": id=10005; method=state=="Collapsed"?"Expand":"Collapse"; break;
      default: throw new InvalidOperationException("Unsupported UI Automation pattern.");
    }
    var type=Uia("IUIAutomation"+kind+"Pattern");
    pattern=Call(element,target,"GetCurrentPattern",id);
    if(pattern==null || !type.IsInstanceOfType(pattern)) throw new InvalidOperationException("The accessibility pattern is unavailable.");
    if(method=="SetValue" && ((int)Call(element,target,"get_CurrentIsPassword")!=0 ||
        (int)Call(type,pattern,"get_CurrentIsReadOnly")!=0 || !hasValue ||
        Convert.ToString(Call(type,pattern,"get_CurrentValue"))!=observedValue))
      throw new InvalidOperationException("The accessibility value changed or is not writable. Observe again.");
    if((kind=="Toggle" && Convert.ToInt32(Call(type,pattern,"get_CurrentToggleState"))!=Array.IndexOf(new[]{"Off","On","Indeterminate"},state)) ||
       (kind=="SelectionItem" && (Convert.ToBoolean(Call(type,pattern,"get_CurrentIsSelected"))?"selected":"not_selected")!=state) ||
       (kind=="ExpandCollapse" && Convert.ToInt32(Call(type,pattern,"get_CurrentExpandCollapseState"))!=Array.IndexOf(new[]{"Collapsed","Expanded","PartiallyExpanded","LeafNode"},state)))
      throw new InvalidOperationException("The accessibility control state changed. Observe again.");
    command=type.GetMethod(method);
  }

  public void SendOnce() {
    var dispatch=System.Threading.Interlocked.Exchange(ref command,null);
    if(dispatch==null) throw new InvalidOperationException("This semantic action has already been consumed.");
    try { dispatch.Invoke(pattern,arguments); }
    finally { GC.KeepAlive(client); }
  }
}
'@
`;
