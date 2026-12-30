// Disposable native diagnostic. Not a product launcher and not included in
// Duya packages. No persistent trust, firewall or host permission changes.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class AppContainerBoundaryFixture {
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
    public static string NewProfile(string name) {
        IntPtr sid;
        int hr=CreateAppContainerProfile(name,name,"Duya disposable boundary fixture",IntPtr.Zero,0,out sid);
        if(hr!=0)Marshal.ThrowExceptionForHR(hr);
        try{return new SecurityIdentifier(sid).Value;}finally{FreeSid(sid);}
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
    static void VerifyToken(IntPtr process,IntPtr sid,bool lpac) {
        IntPtr token;
        Check(OpenProcessToken(process,8,out token),"child TOKEN_QUERY");
        try {
            if(TokenInt(token,29)!=1 || TokenInt(token,30)!=0)
                throw new InvalidOperationException("child is not a zero-capability AppContainer");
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
    // No arbitrary product input. The test supplies a separately copied
    // executable and script in its own disposable directory.
    public static uint Run(string sidText,string exe,string script,string secret,string aap,int port,string cwd,bool lpac) {
        byte[] sidBytes=new byte[new SecurityIdentifier(sidText).BinaryLength];
        new SecurityIdentifier(sidText).GetBinaryForm(sidBytes,0);
        GCHandle pin=GCHandle.Alloc(sidBytes,GCHandleType.Pinned);
        IntPtr attrs=IntPtr.Zero,caps=IntPtr.Zero,opt=IntPtr.Zero,child=IntPtr.Zero,env=IntPtr.Zero,job=IntPtr.Zero;
        ProcessInfo pi=new ProcessInfo();
        bool initialized=false,exited=false;
        try {
            UIntPtr size=UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero,lpac?3:2,0,ref size);
            if(size==UIntPtr.Zero)throw new Win32Exception(Marshal.GetLastWin32Error(),"attribute list size");
            attrs=Marshal.AllocHGlobal(checked((int)size.ToUInt64()));
            Check(InitializeProcThreadAttributeList(attrs,lpac?3:2,0,ref size),"attribute list");
            initialized=true;
            SecurityCapabilities sc=new SecurityCapabilities{Sid=pin.AddrOfPinnedObject(),Capabilities=IntPtr.Zero,Count=0,Reserved=0};
            caps=Marshal.AllocHGlobal(Marshal.SizeOf(sc)); Marshal.StructureToPtr(sc,caps,false);
            opt=Marshal.AllocHGlobal(4); Marshal.WriteInt32(opt,1);
            child=Marshal.AllocHGlobal(4); Marshal.WriteInt32(child,1);
            AddAttribute(attrs,0x20009,caps,Marshal.SizeOf(sc),"security capabilities");
            if(lpac)AddAttribute(attrs,0x2000f,opt,4,"LPAC opt-out");
            AddAttribute(attrs,0x2000e,child,4,"restrict child processes");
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
            StartupEx startup=new StartupEx { start=new Startup {cb=(uint)Marshal.SizeOf(typeof(StartupEx))}, attributes=attrs };
            // The host already selected the exact staged file; Node's default
            // main-module realpath walks C:\ metadata, which the container
            // correctly cannot enumerate. Do not grant drive-root ACLs.
            var cmd=new StringBuilder("\""+exe+"\" --preserve-symlinks-main \""+script+"\" "+(lpac?"blocked":"ordinary-container")+" \""+secret+"\" "+port+" \""+aap+"\"");
            // Suspended until exact token + job membership is confirmed.
            // No handle inheritance at this initial boundary stage.
            Check(CreateProcessW(exe,cmd,IntPtr.Zero,IntPtr.Zero,false,0x08080404,env,cwd,ref startup,out pi),"suspended LPAC Node");
            VerifyToken(pi.process,pin.AddrOfPinnedObject(),lpac);
            Check(AssignProcessToJobObject(job,pi.process),"assign LPAC to job before resume");
            bool member; Check(IsProcessInJob(pi.process,job,out member),"query job membership");
            if(!member)throw new InvalidOperationException("missing exact job membership");
            Check(ResumeThread(pi.thread)!=UInt32.MaxValue,"resume verified LPAC");
            if(WaitForSingleObject(pi.process,15000)!=0)throw new TimeoutException("LPAC fixture did not terminate");
            exited=true;
            uint code;Check(GetExitCodeProcess(pi.process,out code),"child exit");
            return code;
        }finally{
            if(pi.process!=IntPtr.Zero&&!exited){TerminateProcess(pi.process,125);WaitForSingleObject(pi.process,3000);}
            if(pi.thread!=IntPtr.Zero)CloseHandle(pi.thread);
            if(pi.process!=IntPtr.Zero)CloseHandle(pi.process);
            if(job!=IntPtr.Zero)CloseHandle(job);
            if(initialized)DeleteProcThreadAttributeList(attrs);
            foreach(IntPtr p in new[]{attrs,caps,opt,child,env})if(p!=IntPtr.Zero)Marshal.FreeHGlobal(p);
            pin.Free();
        }
    }
}
