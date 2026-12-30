/* Trusted disposable probe, built twice: no CRT imports, then dynamic CRT. */
#include <windows.h>
#ifdef DUYA_DYNAMIC_CRT
#include <stdio.h>
#include <string.h>
int main(void) {
    char input[64];
    if (!fgets(input, sizeof(input), stdin) || strcmp(input, "fixture-owned-stdin\n")) return 27;
    if (puts("fixture-owned-stdout") < 0) return 28;
    return 0;
}
#else
void WINAPI probe_entry(void) {
    char input[64];
    const char expected[]="fixture-owned-stdin\n";
    const char answer[]="fixture-owned-stdout\n";
    DWORD count=0,i;
    if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE),input,sizeof(input),&count,0) || count!=sizeof(expected)-1) ExitProcess(27);
    for(i=0;i<count;i++) if(input[i]!=expected[i]) ExitProcess(27);
    if(!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE),answer,sizeof(answer)-1,&count,0)||count!=sizeof(answer)-1)ExitProcess(28);
    ExitProcess(0);
}
#endif
