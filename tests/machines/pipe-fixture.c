// Windows CI only. A native CLI and its writer inherit the ordinary CRT
// descriptors. No browser, command input or changes to process policies.
#include <stdio.h>
#include <process.h>
#include <io.h>
#include <windows.h>

int main(int argc, char **argv) {
    if (argc == 1) {
        intptr_t child = _spawnl(_P_NOWAIT, argv[0], argv[0], "writer", NULL);
        if (child == -1) return 1;
        CloseHandle((HANDLE)child);
        return getchar() == EOF ? 0 : 2;
    }
    puts("{\"method\":\"child/ready\"}");
    if (fflush(stdout)) return 3;
    for (int i = 0; i < 240; ++i) {
        if (_access("release-child", 0) == 0) {
            if (!CreateDirectoryA("child-done", NULL)) return 6;
            return 0;
        }
        if (_access("probe", 0) == 0 && _access("alive", 0) != 0) {
            puts("{\"method\":\"child/alive\"}");
            if (fflush(stdout)) return 4;
            if (!CreateDirectoryA("alive", NULL)) return 7;
        }
        Sleep(50);
    }
    return 5;
}
