// Disposable native diagnostic. Not a product launcher and not included in
// Duya packages. No persistent trust, firewall or host permission changes.
using System;
using System.ComponentModel;
using System.IO;
using Microsoft.Win32.SafeHandles;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class AppContainerBoundaryFixture {
    [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes {
        public uint size; public IntPtr descriptor; public int inherit;
    }
    [StructLayout(LayoutKind.Sequential)] struct SidAndAttributes {
        public IntPtr sid;public uint attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct SecurityCapabilities {
        public IntPtr Sid, Capabilities; public uint Count, Reserved;
    }
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public uint cb;
        public IntPtr reserved, desktop, title;
        public uint x,y,xsize,ysize,xchars,ychars,fill,flags;
        public ushort show,reserved2;
        public IntPtr reservedPtr,stdin,stdout,stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupEx {
        public Startup start; public IntPtr attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr process,thread; public uint pid,tid;
    }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long perProcessTime,perJobTime;
        public uint flags;
        public UIntPtr minimumWorkingSet,maximumWorkingSet;
        public uint active;
        public UIntPtr affinity;
        public uint priority,scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters {
        public ulong readOps,writeOps,otherOps,readBytes,writeBytes,otherBytes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits basic; public IoCounters counters;
        public UIntPtr processMemory,jobMemory,peakProcess,peakJob;
    }

    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name,string title,string desc,IntPtr caps,uint count,out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int GetAppContainerFolderPath(string sid,out IntPtr path);
    [DllImport("kernelbase.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern bool DeriveCapabilitySidsFromName(string name,out IntPtr groups,out uint groupCount,out IntPtr caps,out uint capCount);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr ptr);
    [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string descriptor,uint revision,out IntPtr security,out uint size);
    [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern int RegCreateKeyExW(IntPtr parent,string path,uint reserved,string cls,uint options,uint access,ref SecurityAttributes security,out IntPtr key,out uint disposition);
    [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern int RegSetValueExW(IntPtr key,string name,uint reserved,uint type,byte[] bytes,uint length);
    [DllImport("advapi32.dll",CharSet=CharSet.Unicode)] static extern int RegDeleteTreeW(IntPtr parent,string path);
    [DllImport("advapi32.dll")] static extern int RegCloseKey(IntPtr key);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AllocConsole();
    [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window,int command);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint GetConsoleProcessList([Out] uint[] processes,uint count);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr value,uint size,out uint returned);
    [DllImport("advapi32.dll")] static extern bool EqualSid(IntPtr a,IntPtr b);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,uint flags,ref UIntPtr size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,UIntPtr attr,IntPtr value,UIntPtr size,IntPtr previous,IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes,string name);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref ExtendedLimits limits,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool member);
    [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr processAttrs,IntPtr threadAttrs,bool inherit,uint flags,IntPtr env,string cwd,ref StartupEx startup,out ProcessInfo pi);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool CreatePipe(out IntPtr read,out IntPtr write,ref SecurityAttributes security,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint exit);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint exit);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static void Check(bool success,string phase) {
        if(!success) {
            int e=Marshal.GetLastWin32Error();
            throw new Win32Exception(e,phase+" (Win32 "+e+": "+new Win32Exception(e).Message+")");
        }
    }
    public static bool HasConsole(){return GetConsoleProcessList(new uint[1],1)>0;}
    public static void DetachTrustedFixtureConsole(){
        // This is called only by the throwaway trusted fixture process,
        // never the parent runner or a sandboxed/untrusted child.
        if(HasConsole())Check(FreeConsole(),"detach trusted diagnostic host console");
        if(HasConsole())throw new InvalidOperationException("trusted diagnostic host still has console");
    }
    public static bool HasPrivateHiddenConsole(){
        uint[] ids=new uint[4];
        uint count=GetConsoleProcessList(ids,(uint)ids.Length);
        IntPtr window=GetConsoleWindow();
        return count==1&&ids[0]==GetCurrentProcessId()&&(window==IntPtr.Zero||!IsWindowVisible(window));
    }
    public static void CreatePrivateTrustedBrokerConsole(){
        DetachTrustedFixtureConsole();
        Check(AllocConsole(),"allocate only the disposable trusted broker console");
        IntPtr window=GetConsoleWindow();
        if(window!=IntPtr.Zero)ShowWindow(window,0);
        if(!HasPrivateHiddenConsole())throw new InvalidOperationException("broker did not acquire a private hidden console");
    }
    static readonly IntPtr CurrentUser=new IntPtr(unchecked((int)0x80000001));
    static void CheckFixtureKey(string path){
        if(!System.Text.RegularExpressions.Regex.IsMatch(path,@"^Software\\DuyaCI-[0-9a-f]{32}$"))
            throw new InvalidOperationException("not the exact disposable registry key");
    }
    public static void CreatePrivateRegistryFixture(string path){
        CheckFixtureKey(path);
        string sid=WindowsIdentity.GetCurrent().User.Value;
        IntPtr descriptor=IntPtr.Zero,key=IntPtr.Zero;uint size,disposition=0;
        bool complete=false;
        Check(ConvertStringSecurityDescriptorToSecurityDescriptorW("O:"+sid+"D:P(A;;KA;;;"+sid+")",1,out descriptor,out size),"synthetic private registry DACL");
        try{
            var security=new SecurityAttributes{size=(uint)Marshal.SizeOf(typeof(SecurityAttributes)),descriptor=descriptor,inherit=0};
            int result=RegCreateKeyExW(CurrentUser,path,0,null,0,0xF003F,ref security,out key,out disposition);
            if(result!=0)throw new Win32Exception(result,"create private registry fixture");
            if(disposition!=1)throw new InvalidOperationException("existing synthetic registry key refused");
            byte[] value=Encoding.Unicode.GetBytes("fixture-only\0");
            result=RegSetValueExW(key,"secret",0,1,value,(uint)value.Length);
            if(result!=0)throw new Win32Exception(result,"write private registry fixture");
            complete=true;
        }finally{
            if(key!=IntPtr.Zero)RegCloseKey(key);
            if(!complete&&disposition==1)RegDeleteTreeW(CurrentUser,path);
            LocalFree(descriptor);
        }
    }
    public static void RemovePrivateRegistryFixture(string path){
        CheckFixtureKey(path);
        int result=RegDeleteTreeW(CurrentUser,path);
        if(result!=0&&result!=2)throw new Win32Exception(result,"cleanup exact registry fixture");
    }
    // Use only the OS-derived application-capability SID. No group SID,
    // guessed capability, external network capability, or added ACL is used.
    public static string RegistryReadCapability(){
        IntPtr groups=IntPtr.Zero,caps=IntPtr.Zero;uint ng=0,nc=0;
        Check(DeriveCapabilitySidsFromName("registryRead",out groups,out ng,out caps,out nc),"derive registryRead capability");
        try{
            if(nc!=1)throw new InvalidOperationException("registryRead must derive exactly one application capability");
            var sid=new SecurityIdentifier(Marshal.ReadIntPtr(caps)).Value;
            if(!sid.StartsWith("S-1-15-3-",StringComparison.Ordinal))throw new InvalidOperationException("not application capability SID");
            return sid;
        }finally{
            foreach(var pair in new[]{new Tuple<IntPtr,uint>(groups,ng),new Tuple<IntPtr,uint>(caps,nc)}){
                if(pair.Item1==IntPtr.Zero)continue;
                for(int i=0;i<pair.Item2;i++)LocalFree(Marshal.ReadIntPtr(pair.Item1,i*IntPtr.Size));
                LocalFree(pair.Item1);
            }
        }
    }
    sealed class CapabilityLease:IDisposable {
        GCHandle pin;
        public IntPtr attributes=IntPtr.Zero,sid=IntPtr.Zero;
        public uint count=0;
        public CapabilityLease(string sidText){
            if(String.IsNullOrEmpty(sidText))return;
            // The only nonzero diagnostic profile is the OS-derived
            // registryRead SID. Do not accept an arbitrary capability list.
            if(sidText!=RegistryReadCapability())throw new InvalidOperationException("unexpected capability");
            var identity=new SecurityIdentifier(sidText);
            var bytes=new byte[identity.BinaryLength];identity.GetBinaryForm(bytes,0);
            pin=GCHandle.Alloc(bytes,GCHandleType.Pinned);sid=pin.AddrOfPinnedObject();
            var entry=new SidAndAttributes{sid=sid,attributes=4};
            attributes=Marshal.AllocHGlobal(Marshal.SizeOf(entry));Marshal.StructureToPtr(entry,attributes,false);
            count=1;
        }
        public void Dispose(){if(attributes!=IntPtr.Zero)Marshal.FreeHGlobal(attributes);if(pin.IsAllocated)pin.Free();}
    }
    public static string NewProfile(string name,string registryCapability){
        using(var capability=new CapabilityLease(registryCapability)){
            IntPtr sid;
            int hr=CreateAppContainerProfile(name,name,"Duya disposable boundary fixture",capability.attributes,capability.count,out sid);
            if(hr!=0)Marshal.ThrowExceptionForHR(hr);
            try{return new SecurityIdentifier(sid).Value;}finally{FreeSid(sid);}
        }
    }
    public static string ProfileFolder(string sid) {
        IntPtr path;
        int hr=GetAppContainerFolderPath(sid,out path);
        if(hr!=0)Marshal.ThrowExceptionForHR(hr);
        try{return Marshal.PtrToStringUni(path);}finally{Marshal.FreeCoTaskMem(path);}
    }
    public static void RemoveProfile(string name) {
        int hr=DeleteAppContainerProfile(name);
        if(hr!=0)Marshal.ThrowExceptionForHR(hr);
    }
    static IntPtr TokenValue(IntPtr token,int kind) {
        uint required;
        GetTokenInformation(token,kind,IntPtr.Zero,0,out required);
        if(required==0)throw new Win32Exception(Marshal.GetLastWin32Error(),"token information size "+kind);
        IntPtr buffer=Marshal.AllocHGlobal((int)required);
        if(!GetTokenInformation(token,kind,buffer,required,out required)) {
            int error=Marshal.GetLastWin32Error();Marshal.FreeHGlobal(buffer);
            throw new Win32Exception(error,"token information "+kind);
        }
        return buffer;
    }
    static int TokenInt(IntPtr token,int kind) {
        IntPtr value=TokenValue(token,kind);
        try{return Marshal.ReadInt32(value);}finally{Marshal.FreeHGlobal(value);}
    }
    static void VerifyToken(IntPtr process,IntPtr sid,bool lpac,CapabilityLease capability) {
        IntPtr token;
        Check(OpenProcessToken(process,8,out token),"child TOKEN_QUERY");
        try {
            if(TokenInt(token,29)!=1 || TokenInt(token,30)!=capability.count)
                throw new InvalidOperationException("child AppContainer capability count mismatch");
            if(capability.count==1){
                IntPtr capInfo=TokenValue(token,30);
                try{
                    IntPtr capSid=Marshal.ReadIntPtr(capInfo,IntPtr.Size);
                    uint flags=(uint)Marshal.ReadInt32(capInfo,IntPtr.Size*2);
                    if(!EqualSid(capSid,capability.sid)|| (flags&4)==0 || (flags&16)!=0)
                        throw new InvalidOperationException("child registryRead SID/type mismatch");
                    Console.WriteLine("Verified exact single enabled application capability: "+new SecurityIdentifier(capSid).Value);
                }finally{Marshal.FreeHGlobal(capInfo);}
            }
            // Class 46 is not a supported Win32 query on all Windows builds.
            // Only this known, trusted disposable probe may continue in
            // that case to compare actual AAP-only access with an ordinary
            // AppContainer. Never claim independent LPAC token attestation.
            try {
                if(TokenInt(token,46)!=(lpac?1:0))
                    throw new InvalidOperationException("child token LPAC policy mismatch");
            }catch(Win32Exception e) when(e.NativeErrorCode==87) {
                Console.WriteLine("Win32 class 46 unavailable; actual AAP-only access control will distinguish the trusted probe.");
            }
            IntPtr field=TokenValue(token,31);
            try{if(!EqualSid(Marshal.ReadIntPtr(field),sid))throw new InvalidOperationException("wrong child package SID");}
            finally{Marshal.FreeHGlobal(field);}
        }finally{CloseHandle(token);}
    }
    static void AddAttribute(IntPtr attributes,uint key,IntPtr value,int bytes,string name) {
        Check(UpdateProcThreadAttribute(attributes,0,(UIntPtr)key,value,(UIntPtr)bytes,IntPtr.Zero,IntPtr.Zero),name);
    }
    static string ReadReceipt(ref IntPtr handle){
        using(var output=new FileStream(new SafeFileHandle(handle,true),FileAccess.Read)){
            handle=IntPtr.Zero;
            byte[] bytes=new byte[8193];int offset=0,n;
            while(offset<bytes.Length&&(n=output.Read(bytes,offset,bytes.Length-offset))>0)offset+=n;
            if(offset>8192)throw new InvalidOperationException("fixture receipt too large");
            return Encoding.UTF8.GetString(bytes,0,offset);
        }
    }
    // No arbitrary product input. The test supplies a separately copied
    // executable and script in its own disposable directory.
    public static uint Run(string sidText,string exe,string script,string secret,string aap,int port,string cwd,bool lpac,string variant,uint consoleFlags,string registryCapability,string privateRegistryKey) {
        byte[] sidBytes=new byte[new SecurityIdentifier(sidText).BinaryLength];
        new SecurityIdentifier(sidText).GetBinaryForm(sidBytes,0);
        GCHandle pin=GCHandle.Alloc(sidBytes,GCHandleType.Pinned);
        IntPtr attrs=IntPtr.Zero,caps=IntPtr.Zero,opt=IntPtr.Zero,child=IntPtr.Zero,env=IntPtr.Zero,job=IntPtr.Zero,handleList=IntPtr.Zero;
        IntPtr childRead=IntPtr.Zero,parentWrite=IntPtr.Zero,parentRead=IntPtr.Zero,childWrite=IntPtr.Zero,parentError=IntPtr.Zero,childError=IntPtr.Zero;
        ProcessInfo pi=new ProcessInfo();
        bool initialized=false,exited=false;
        var capability=new CapabilityLease(registryCapability);
        if(capability.count!=0&&!lpac)throw new InvalidOperationException("nonzero capabilities require LPAC diagnostic");
        try {
            UIntPtr size=UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero,lpac?4:3,0,ref size);
            if(size==UIntPtr.Zero)throw new Win32Exception(Marshal.GetLastWin32Error(),"attribute list size");
            attrs=Marshal.AllocHGlobal(checked((int)size.ToUInt64()));
            Check(InitializeProcThreadAttributeList(attrs,lpac?4:3,0,ref size),"attribute list");
            initialized=true;
            SecurityCapabilities sc=new SecurityCapabilities{Sid=pin.AddrOfPinnedObject(),Capabilities=capability.attributes,Count=capability.count,Reserved=0};
            caps=Marshal.AllocHGlobal(Marshal.SizeOf(sc)); Marshal.StructureToPtr(sc,caps,false);
            opt=Marshal.AllocHGlobal(4); Marshal.WriteInt32(opt,1);
            child=Marshal.AllocHGlobal(4); Marshal.WriteInt32(child,1);
            AddAttribute(attrs,0x20009,caps,Marshal.SizeOf(sc),"security capabilities");
            if(lpac)AddAttribute(attrs,0x2000f,opt,4,"LPAC opt-out");
            AddAttribute(attrs,0x2000e,child,4,"restrict child processes");
            var pipeSecurity=new SecurityAttributes{size=(uint)Marshal.SizeOf(typeof(SecurityAttributes)),inherit=1};
            Check(CreatePipe(out childRead,out parentWrite,ref pipeSecurity,65536),"private input pipe");
            Check(CreatePipe(out parentRead,out childWrite,ref pipeSecurity,65536),"private output pipe");
            Check(SetHandleInformation(parentWrite,1,0),"noninheritable parent input");
            Check(SetHandleInformation(parentRead,1,0),"noninheritable parent output");
            Check(CreatePipe(out parentError,out childError,ref pipeSecurity,65536),"private stderr pipe");
            Check(SetHandleInformation(parentError,1,0),"noninheritable parent stderr");
            handleList=Marshal.AllocHGlobal(IntPtr.Size*3);
            Marshal.WriteIntPtr(handleList,0,childRead);
            Marshal.WriteIntPtr(handleList,IntPtr.Size,childWrite);
            Marshal.WriteIntPtr(handleList,IntPtr.Size*2,childError);
            AddAttribute(attrs,0x20002,handleList,IntPtr.Size*3,"exact inherited child handles");
            job=CreateJobObjectW(IntPtr.Zero,null);
            Check(job!=IntPtr.Zero,"job object");
            ExtendedLimits limits=new ExtendedLimits {basic=new BasicLimits{flags=0x2008,active=1}};
            Check(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(limits)),"single-process kill-on-close job");
            // Explicit minimal environment, never forward the parent's secrets.
            // CreateProcess's native AppContainer environment construction
            // rewrites LOCALAPPDATA, TEMP and TMP, and requires the OS profile
            // entries to be present (otherwise Win32 ERROR_ENVVAR_NOT_FOUND).
            var safeNames=new[]{"APPDATA","HOMEDRIVE","HOMEPATH","LOCALAPPDATA","ProgramData","SystemDrive","SystemRoot","TEMP","TMP","USERPROFILE","WINDIR"};
            var safeEnv=new StringBuilder();
            foreach(string name in safeNames) {
                string value=Environment.GetEnvironmentVariable(name);
                if(String.IsNullOrEmpty(value))throw new InvalidOperationException("missing OS path variable "+name);
                safeEnv.Append(name).Append('=').Append(value).Append('\0');
            }
            safeEnv.Append('\0');
            env=Marshal.StringToHGlobalUni(safeEnv.ToString());
            // Preserve original process creation flags. From a trusted
            // GUI-like parent without any console, hide any automatically
            // assigned child console rather than adding CREATE_NO_WINDOW
            // or attaching to an unrelated parent.
            StartupEx startup=new StartupEx { start=new Startup {cb=(uint)Marshal.SizeOf(typeof(StartupEx)),flags=HasConsole()?0x100U:0x101U,show=0,stdin=childRead,stdout=childWrite,stderr=childError}, attributes=attrs };
            // The host already selected the exact staged file; Node's default
            // main-module realpath walks C:\ metadata, which the container
            // correctly cannot enumerate. Do not grant drive-root ACLs.
            if(consoleFlags!=0&&consoleFlags!=0x08000000)throw new InvalidOperationException("unknown diagnostic console mode");
            string command="\""+exe+"\"";
            switch(variant){
                case "native-static": case "native-dynamic": break;
                case "registry-probe": command+=" restricted \""+privateRegistryKey+"\"";break;
                case "node-version": command+=" --version"; break;
                case "node-e": command+=" -e \"const fs=require('node:fs');if(fs.readFileSync(0,'utf8')!=='fixture-owned-stdin\\n')process.exit(27);fs.writeSync(1,'fixture-owned-stdout\\n')\"";break;
                case "node-script":
                    command+=" --preserve-symlinks-main \""+script+"\" "+(lpac?"blocked":"ordinary-container")+" \""+secret+"\" "+port+" \""+aap+"\"";break;
                default: throw new InvalidOperationException("unknown diagnostic image");
            }
            var cmd=new StringBuilder(command);
            // Suspended until exact token + job membership is confirmed.
            // Inherit only the exact child pipe ends, not host handles.
            // CREATE_NO_WINDOW and CREATE_NEW_CONSOLE both produced
            // DLL_INIT_FAILED. This trusted disposable probe isolates the
            // original working creation flags while retaining exact pipes.
            // It is NOT an attestation of a headless production launch.
            Check(CreateProcessW(exe,cmd,IntPtr.Zero,IntPtr.Zero,true,0x00080404|consoleFlags,env,cwd,ref startup,out pi),"suspended AppContainer Node");
            CloseHandle(childRead);childRead=IntPtr.Zero;
            CloseHandle(childWrite);childWrite=IntPtr.Zero;
            CloseHandle(childError);childError=IntPtr.Zero;
            VerifyToken(pi.process,pin.AddrOfPinnedObject(),lpac,capability);
            Check(AssignProcessToJobObject(job,pi.process),"assign LPAC to job before resume");
            bool member; Check(IsProcessInJob(pi.process,job,out member),"query job membership");
            if(!member)throw new InvalidOperationException("missing exact job membership");
            using(var input=new FileStream(new SafeFileHandle(parentWrite,true),FileAccess.Write)){
                parentWrite=IntPtr.Zero;
                var packet=Encoding.UTF8.GetBytes("fixture-owned-stdin\n");
                input.Write(packet,0,packet.Length);
            }
            Check(ResumeThread(pi.thread)!=UInt32.MaxValue,"resume verified AppContainer");
            if(WaitForSingleObject(pi.process,15000)!=0)throw new TimeoutException("LPAC fixture did not terminate");
            exited=true;
            uint code;Check(GetExitCodeProcess(pi.process,out code),"child exit");
            string receipt=ReadReceipt(ref parentRead);
            string errors=ReadReceipt(ref parentError);
            if(code==0){
                bool valid=variant=="node-version"?System.Text.RegularExpressions.Regex.IsMatch(receipt,@"^v22\.\d+\.\d+\r?\n$"):
                    receipt.Replace("\r\n","\n")=="fixture-owned-stdout\n";
                if(!valid||errors.Length!=0)throw new InvalidOperationException("unexpected exact fixture receipt: "+receipt+" stderr: "+errors);
            }else Console.WriteLine("child diagnostic: "+receipt+" stderr: "+errors);
            return code;
        }finally{
            if(pi.process!=IntPtr.Zero&&!exited){TerminateProcess(pi.process,125);WaitForSingleObject(pi.process,3000);}
            if(pi.thread!=IntPtr.Zero)CloseHandle(pi.thread);
            if(pi.process!=IntPtr.Zero)CloseHandle(pi.process);
            if(job!=IntPtr.Zero)CloseHandle(job);
            foreach(IntPtr h in new[]{childRead,parentWrite,parentRead,childWrite,parentError,childError})if(h!=IntPtr.Zero)CloseHandle(h);
            if(initialized)DeleteProcThreadAttributeList(attrs);
            foreach(IntPtr p in new[]{attrs,caps,opt,child,env,handleList})if(p!=IntPtr.Zero)Marshal.FreeHGlobal(p);
            capability.Dispose();
            pin.Free();
        }
    }
}
