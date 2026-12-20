import { expect, spyOn, test } from "bun:test";
import { handleApiRequest } from "../src/server/http";
import { queryClient, signedOut, trpcClient } from "../src/web/lib/trpc";

test("sign-out and expired queries and mutations clear private data and replace the page with login", async () => {
    const redirects: string[] = [];
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const fakeWindow = { location: { replace: (target: string) => redirects.push(target) } };
    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
    const requestApi = async (url: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(new URL(String(url), "http://localhost:8000"), init);
        const response = await handleApiRequest(request, { clientIp: "127.0.0.1" });
        if (!response) throw new Error("Missing tRPC response");
        return response;
    };
    const http = spyOn(globalThis, "fetch").mockImplementation(Object.assign(requestApi, { preconnect: fetch.preconnect }));
    const privateKey = ["private"];
    try {
        queryClient.setQueryData(privateKey, "cached");
        signedOut();
        expect(queryClient.getQueryData(privateKey)).toBeUndefined();
        expect(redirects).toEqual(["/login"]);

        queryClient.setQueryData(privateKey, "cached");
        const read = queryClient.fetchQuery({ queryKey: ["servers"], queryFn: () => trpcClient.mcpServers.list.query() });
        await expect(read).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
        expect(queryClient.getQueryData(privateKey)).toBeUndefined();
        expect(redirects).toHaveLength(2);

        queryClient.setQueryData(privateKey, "cached");
        const write = queryClient.getMutationCache().build(queryClient, {
            mutationFn: () => trpcClient.tokens.revoke.mutate({ id: 1 }),
        });
        await expect(write.execute(undefined)).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
        expect(queryClient.getQueryData(privateKey)).toBeUndefined();
        expect(redirects).toEqual(["/login", "/login", "/login"]);
        expect(http).toHaveBeenCalledTimes(2);
    } finally {
        http.mockRestore();
        queryClient.clear();
        if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
        else Reflect.deleteProperty(globalThis, "window");
    }
});
