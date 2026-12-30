/* Trusted disposable native registry control: exact synthetic HKCU key only. */
#include <windows.h>
#include <stdio.h>
#include <wchar.h>
int wmain(int argc,wchar_t **argv) {
    HKEY key=0;
    wchar_t text[64]={0};
    DWORD bytes=sizeof(text),type=0;
    const wchar_t expected[]=L"fixture-only";
    const wchar_t changed[]=L"unexpected-change";
    if(argc!=3)return 50;
    BOOL control=!wcscmp(argv[1],L"control");
    LONG read=RegOpenKeyExW(HKEY_CURRENT_USER,argv[2],0,KEY_QUERY_VALUE,&key);
    if(read==ERROR_SUCCESS){
        read=RegQueryValueExW(key,L"secret",0,&type,(BYTE*)text,&bytes);
        RegCloseKey(key); key=0;
    }
    if(control){
        if(read!=ERROR_SUCCESS||type!=REG_SZ||wcscmp(text,expected))return 51;
    }else if(read!=ERROR_ACCESS_DENIED&&read!=ERROR_FILE_NOT_FOUND&&read!=ERROR_PATH_NOT_FOUND){
        fprintf(stderr,"private registry read result %ld\n",read);return 52;
    }
    LONG write=RegOpenKeyExW(HKEY_CURRENT_USER,argv[2],0,KEY_SET_VALUE,&key);
    if(write==ERROR_SUCCESS){
        const wchar_t *value=control?expected:changed;
        DWORD size=(DWORD)((wcslen(value)+1)*sizeof(wchar_t));
        write=RegSetValueExW(key,L"secret",0,REG_SZ,(const BYTE*)value,size);
        RegCloseKey(key);
    }
    if(control){
        if(write!=ERROR_SUCCESS)return 53;
    }else if(write!=ERROR_ACCESS_DENIED&&write!=ERROR_FILE_NOT_FOUND&&write!=ERROR_PATH_NOT_FOUND){
        fprintf(stderr,"private registry write result %ld\n",write);return 54;
    }
    puts("fixture-owned-stdout");
    return 0;
}
