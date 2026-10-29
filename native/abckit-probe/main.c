#include <libabckit/c/abckit.h>

#include <stdio.h>

int main(void)
{
    const struct AbckitApi *api = AbckitGetApiImpl(ABCKIT_VERSION_RELEASE_1_0_0);
    if (api == NULL) {
        fputs("AbckitGetApiImpl returned NULL\n", stderr);
        return 1;
    }
    if (api->apiVersion != ABCKIT_VERSION_RELEASE_1_0_0) {
        fprintf(stderr, "unexpected API version: %d\n", api->apiVersion);
        return 2;
    }
    if (api->getLastError == NULL || api->openAbc == NULL || api->writeAbc == NULL || api->closeFile == NULL ||
        api->destroyGraph == NULL || api->setNeedOptimize == NULL) {
        fputs("top-level API contains a NULL function pointer\n", stderr);
        return 3;
    }
    if (api->getLastError() != ABCKIT_STATUS_NO_ERROR) {
        fprintf(stderr, "unexpected initial status: %d\n", api->getLastError());
        return 4;
    }
    printf("AbcKit API %d loaded; top-level function table is complete.\n", api->apiVersion);
    return 0;
}
