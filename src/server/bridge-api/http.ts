import { json, type RequestInfo } from "../request";
import { notFound } from "./responses";
import { listLocalServers, reportServerTools, revision, whoAmI } from "./servers";
import { closeToolCall, openToolCall } from "./tool-calls";

type Handler = (request: Request, info: RequestInfo, id: number) => Response | Promise<Response>;

const ROUTES: { method: string; path: RegExp; handle: Handler }[] = [
    { method: "GET", path: /^servers$/, handle: listLocalServers },
    { method: "GET", path: /^revision$/, handle: revision },
    { method: "GET", path: /^whoami$/, handle: whoAmI },
    { method: "PUT", path: /^servers\/(\d+)\/tools$/, handle: reportServerTools },
    { method: "POST", path: /^tool-calls$/, handle: openToolCall },
    { method: "PATCH", path: /^tool-calls\/(\d+)$/, handle: closeToolCall },
];

/** Handles every request under `/bridge/`. `path` is what follows that prefix, e.g. `servers`. */
export async function handleBridgeApi(request: Request, info: RequestInfo, path: string): Promise<Response> {
    const matching = ROUTES.filter((route) => route.path.test(path));
    if (matching.length === 0) return notFound();

    const route = matching.find((candidate) => candidate.method === request.method);
    if (!route) {
        return json(
            { error: "Method not allowed." },
            { status: 405, headers: { allow: matching.map((candidate) => candidate.method).join(", ") } },
        );
    }

    return route.handle(request, info, Number(route.path.exec(path)?.[1]));
}
